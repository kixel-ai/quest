// What the sender keeps, drops, and says when an upload, token, or GitHub fails.

import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload, type RecordUpload } from "@kixel-ai/quest-core/record";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ROUTING_AGE } from "../src/review/routing";
import { digest } from "../src/sys/user-config";
import { flushRequest, queue, writeFailure } from "../src/telemetry/queue";
import { heartbeat, nextRetry, sendPass } from "../src/telemetry/send";
import { type Session, TOKEN_MAX_TIMEOUT } from "../src/telemetry/sessions";
import { configureIngest } from "./kixel-fakes";
import {
	checkout,
	ENDPOINT,
	flushing,
	home,
	pending,
	quarantined,
	sender,
	session,
	stopped,
	transcript,
	URL_,
	unpriced,
} from "./send-fixture";

test("a token Kixel Quest refuses at GET /ingest/repositories keeps the queue and stops sending until it changes", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const refusing = sender(env, 200, [session("s1", "quest/m0/a")]);
	const fetch = refusing.deps.fetch;
	refusing.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input) === `${URL_}/ingest/repositories`
			? new Response("", { status: 401 })
			: fetch(input, init)) as typeof globalThis.fetch;
	expect(await sendPass(refusing.deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 0, refused: true },
	]);
	expect(pending(env)).toHaveLength(1);
	expect(queue(stopped(root), env)).toEqual({
		notices: [expect.stringContaining("refused this host's token (401)")],
		queued: false,
	});
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
});

test("a refusal at upload stops the pass's other repositories and keeps what is queued", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	queue({ ...stopped(other), session: "s2" }, env);
	const refusing = sender(
		env,
		401,
		[session("s1", "quest/m0/a"), session("s2", "main", { repositories: ["acme/other"] })],
		undefined,
		["acme/proj", "acme/other"],
	);
	expect(await sendPass(refusing.deps)).toHaveLength(1);
	expect(refusing.uploads).toHaveLength(1);
	expect(pending(env)).toHaveLength(2);
});

test.each([`${URL_}/ingest/repositories`, `${URL_}/ingest/prices`, ENDPOINT, `${URL_}/ingest/heartbeats`])(
	"a 403 at %s, as from a proxy, refuses no token and loses nothing",
	async (path) => {
		const env = home();
		const root = checkout();
		queue(stopped(root), env);
		const { deps, clock, beats } = sender(env, 200, [session("s1", "quest/m0/a")]);
		const blocked = {
			...deps,
			fetch: (async (input: string | URL | Request, init?: RequestInit) =>
				String(input) === path ? new Response("blocked", { status: 403 }) : deps.fetch(input, init)) as typeof fetch,
		};
		if (path.endsWith("heartbeats")) await expect(heartbeat(blocked)).rejects.toThrow("answered 403: blocked");
		else {
			await expect(sendPass(blocked)).rejects.toThrow("403: blocked (tried again by the first flush after 1 minute)");
			// The group backs off.
			expect(await sendPass(deps)).toEqual([]);
		}
		expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "records", "refused"))).toBe(false);
		expect(pending(env)).toHaveLength(1);
		expect(queue({ ...stopped(root), session: "s2" }, env).queued).toBe(true);
		clock.now += 60_000;
		await sendPass({ ...deps, sessions: async () => [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")] });
		await heartbeat(deps);
		expect(pending(env)).toEqual([]);
		expect(
			beats
				.at(-1)!
				.body.ended.map((ended) => ended.session)
				.sort(),
		).toEqual(["s1", "s2"]);
	},
);

test("a malformed queue file is moved aside and said, and the stops behind it are sent", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	const broken = { "0.json": '{"harness":"cla', "1.json": "", "2.json": "null", "3.json": '{"harness":"claude"}' };
	for (const [name, text] of Object.entries(broken)) writeFileSync(join(dir, name), text);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	expect(await sendPass(deps)).toHaveLength(1);
	expect(uploads).toHaveLength(1);
	expect(pending(env)).toEqual(["corrupt"]);
	for (const [name, text] of Object.entries(broken))
		expect(readFileSync(join(dir, "corrupt", name), "utf8")).toBe(text);
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining(`moved a malformed queued upload to ${join(dir, "corrupt", "0.json")}`),
	]);
});

test("a corrupt review a pass moves aside is said by the next stop, though the pass's records were sent", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "reviews", digest(URL_));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "0-1-7-a.json"), "{", { mode: 0o600 });
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	expect(await flushing(sent).once()).toBe(true);
	expect(sent.uploads).toHaveLength(1);
	expect(queue(stopped(root), env).notices).toEqual([expect.stringContaining("moved a malformed queued upload")]);
});

/** Give up on every request at once, returning each one's allowance. */
function expireRequests() {
	const allowed: number[] = [];
	const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		allowed.push(ms);
		return AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError"));
	});
	return { allowed, [Symbol.dispose]: () => timeout.mockRestore() };
}

/** A server that never answers `path`, so only its request's signal ends it. */
const stalling = (path: string, answer: typeof fetch) =>
	((input: string | URL | Request, init?: RequestInit) => {
		if (!String(input).startsWith(path)) return answer(input, init);
		return new Promise((_, reject) => {
			if (init?.signal?.aborted) reject(init.signal.reason);
			else init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
		});
	}) as typeof fetch;

test.each([
	`${URL_}/ingest/repositories`,
	`${URL_}/ingest/prices`,
	ENDPOINT,
	`${URL_}/ingest/heartbeats`,
	"https://api.github.com/",
])("a request to %s that never answers ends the pass, releasing its lock and keeping the queue", async (path) => {
	const env = home();
	queue(stopped(checkout()), env);
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	const github = sent.deps.github();
	sent.deps.github = () => ({ ...github, fetch: stalling(path, github.fetch) });
	sent.deps.fetch = stalling(path, sent.deps.fetch);
	const { once, locks, log } = flushing(sent);
	using expired = expireRequests();
	expect(await once()).toBe(false);
	expect(expired.allowed).toContain(30_000);
	expect(log.join("\n")).toContain("timed out");
	expect(locks.size).toBe(0);
	expect(pending(env)).toHaveLength(path.endsWith("heartbeats") ? 0 : 1);
});

test("a Kixel Quest that cannot say what it serves fails the pass, keeping the queue", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const down = sender(env, 200, [session("s1", "quest/m0/a")]);
	const fetch = down.deps.fetch;
	down.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input) === `${URL_}/ingest/repositories`
			? new Response("", { status: 503 })
			: fetch(input, init)) as typeof globalThis.fetch;
	await expect(sendPass(down.deps)).rejects.toThrow("answered HTTP 503");
	expect(pending(env)).toHaveLength(1);
});

test("a failed upload stays queued and is said once; a refused token stops sending", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const failing = sender(env, 500, [session("s1", "quest/m0/a")]);
	await expect(sendPass(failing.deps)).rejects.toThrow("answered 500");
	failing.clock.now += 60_000;
	expect(pending(env)).toHaveLength(1);
	const again = queue(stopped(root), env);
	expect(again.notices).toEqual([expect.stringContaining("answered 500")]);
	expect(queue(stopped(root), env).notices).toEqual([]);

	const refusing = sender(env, 401, [session("s1", "quest/m0/a")]);
	expect(await sendPass(refusing.deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 1, refused: true },
	]);
	expect(pending(env)).toHaveLength(3);
	expect(queue(stopped(root), env)).toEqual({
		notices: [expect.stringContaining("refused this host's token (401)")],
		queued: false,
	});
	// A new token is tried again.
	configureIngest(env, URL_, "fresh");
	expect(queue(stopped(root), env).queued).toBe(true);
});

test("a token a new sign-in replaced during the pass keeps the queue for the new one", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const sessions = [session("s1", "quest/m0/a")];
	// Signing in again revokes the token the pass read before its upload answers.
	const revoked = sender(env, 401, sessions, () => configureIngest(env, URL_, "fresh"));
	expect(await sendPass(revoked.deps)).toEqual([]);
	expect(pending(env)).toHaveLength(1);
	const { deps, uploads } = sender(env, 200, sessions);
	await sendPass(deps);
	expect(uploads.map((upload) => upload.token)).toEqual(["Bearer fresh"]);
	expect(pending(env)).toEqual([]);
});

test("a price catalog 401 refuses remembered sessions without turning the clean notice into a failure", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const pass = sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))]);
	await sendPass(pass.deps);
	const fetch = pass.deps.fetch;
	pass.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input) === `${URL_}/ingest/prices` ? new Response("", { status: 401 }) : fetch(input, init)) as typeof fetch;
	expect(await sendPass(pass.deps)).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([expect.stringContaining("refused this host's token (401)")]);
});

test("the sender fails loud without token-max, keeping the queue", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	await expect(sendPass(sender(env, 200, null).deps)).rejects.toThrow("token-max is not installed");
	expect(pending(env)).toHaveLength(1);
});

test("a failing group backs off, doubling, without widening the others' window", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const failing = sender(env, 500, [session("s1", "quest/m0/a")]);
	await expect(sendPass(failing.deps)).rejects.toThrow("tried again by the first flush after 1 minute");
	// Within its wait, the group sits the pass out: no token-max run, no upload.
	failing.clock.now += 30_000;
	expect(await sendPass(failing.deps)).toEqual([]);
	expect(failing.windows).toHaveLength(1);
	failing.clock.now += 30_000;
	await expect(sendPass(failing.deps)).rejects.toThrow("tried again by the first flush after 2 minutes");
	failing.clock.now += 60_000;
	expect(await sendPass(failing.deps)).toEqual([]);
	// Another repository's stop, queued later, is sent from its own start meanwhile.
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	writeFileSync(join(other, "later.jsonl"), `{"type":"user","timestamp":"2026-11-06T11:00:00Z"}\n`);
	queue({ ...stopped(other), session: "s2", transcript: join(other, "later.jsonl") }, env);
	const others = sender(env, 200, [session("s2", "main", { repositories: ["acme/other"] })], undefined, [
		"acme/proj",
		"acme/other",
	]);
	expect(await sendPass(others.deps)).toHaveLength(1);
	expect(others.windows).toEqual([new Date("2026-11-06T11:00:00Z")]);
	// Once its wait ends, the first group is tried again and sent.
	failing.clock.now += 60_000;
	const fixed = sender(env, 200, [session("s1", "quest/m0/a")]);
	expect(await sendPass(fixed.deps)).toHaveLength(1);
	expect(fixed.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test.each(["parent", "grandparent", "folder"])(
	"a %s lookup timeout backs off only the group needing it",
	async (lookup) => {
		const env = home();
		const first = checkout();
		const second = checkout();
		execFileSync("git", ["-C", second, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
		queue(stopped(first), env);
		queue({ ...stopped(second), session: "s2" }, env);
		const selfSufficient = session("s1", "quest/m0/a");
		const needsFallback = session("s2", "quest/m0/b", {
			// Even if the failed group also needed a folder lookup, the other one does not.
			repositories: lookup === "grandparent" ? ["acme/other"] : null,
			parent: lookup === "folder" ? null : "parent",
		});
		const pass = sender(env, 200, [selfSufficient, needsFallback], undefined, ["acme/proj", "acme/other"]);
		pass.deps.sessions = async (_prices, _since, only) => {
			if (only?.roots.includes("s1")) return [selfSufficient];
			if (only?.roots.includes("s2")) return [needsFallback];
			if (lookup === "grandparent" && only?.roots.includes("parent"))
				return [session("parent", "main", { parent: "grandparent" })];
			if (lookup === "folder" ? only !== undefined : only?.roots[0] !== lookup) throw new Error("unexpected scan");
			throw new Error("token-max sessions timed out after 0.1s");
		};
		await expect(sendPass(pass.deps)).rejects.toThrow("token-max sessions timed out after 0.1s");
		expect(pass.uploads).toHaveLength(1);
		expect(parseUpload(pass.uploads[0]!.body).records.map((record) => record.session)).toEqual(["s1"]);
		expect(pending(env)).toHaveLength(1);
	},
);

test.each([
	["cost", { cost: -1 }],
	["models[0].input", { models: [{ ...session("s", "b").models[0]!, input: 1.5 }] }],
	["models", { models: Array(2).fill({ ...session("s", "b").models[0]!, output: Number.MAX_SAFE_INTEGER }) }],
	["end", { end: Date.parse("2400-01-01T00:00:00Z") }],
] satisfies [string, Partial<Session>][])(
	"a session record no post could store, by its %s, is set aside unposted, and its group still sends",
	async (field, broken) => {
		const env = home();
		const root = checkout();
		queue(stopped(root), env);
		queue({ ...stopped(root), session: "s2" }, env);
		const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a", broken), session("s2", "quest/m0/a")]);
		const log: string[] = [];
		expect(await sendPass(deps, (line) => log.push(line))).toEqual([expect.objectContaining({ records: 1 })]);
		expect(uploads.flatMap((each) => parseUpload(each.body).records.map((r) => r.session))).toEqual(["s2"]);
		expect(quarantined(env)).toEqual({ s1: expect.stringContaining(`: ${field} `) });
		expect(log).toEqual([expect.stringContaining("claude session s1 was not stored and moved to")]);
		expect(pending(env)).toEqual([]);
	},
);

test("a session token-max does not list yet is sent by the next pass", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const none = sender(env, 200, []);
	expect(await sendPass(none.deps)).toEqual([]);
	expect(none.uploads).toEqual([]);
	expect(pending(env)).toHaveLength(1);
	expect(existsSync(flushRequest(env))).toBe(true);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(deps);
	expect(uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("a session token-max no longer lists is dropped and said by its second pass, without holding back the rest", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	queue({ ...stopped(root), session: "gone" }, env);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const targeted = deps.sessions;
	deps.sessions = async (prices, since, only) => {
		if (only) return targeted(prices, since, only);
		throw new Error("unfiltered scan should not run");
	};
	expect(await sendPass(deps)).toEqual([{ endpoint: ENDPOINT, repository: "acme/proj", records: 1, refused: false }]);
	expect(parseUpload(uploads[0]!.body).records.map((r) => r.session)).toEqual(["s1"]);
	expect(pending(env)).toHaveLength(1);
	expect(await sendPass(deps)).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining("lists no claude session gone on this host, so its record was dropped"),
	]);
});

test("a stop queued while its earlier record uploads stays queued", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = sender(env, 200, [session("s1", "quest/m0/a")], () => {
		if (first.uploads.length === 1) queue(stopped(root), env);
	});
	await sendPass(first.deps);
	expect(pending(env)).toHaveLength(1);
	const next = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("a queued session waits unsent for a token to replace the refused one, unless too old to attribute", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	const [name] = readdirSync(dir);
	const aged = (at: number) => utimesSync(join(dir, name!), new Date(at), new Date(at));
	const refusing = sender(env, 401, [session("s1", "quest/m0/a")]);
	await sendPass(refusing.deps);
	const later = sender(env, 200, [session("s1", "quest/m0/a")]);
	aged(later.clock.now - ROUTING_AGE);
	await sendPass(later.deps);
	expect(later.uploads).toEqual([]);
	expect(later.asked).toEqual([]);
	expect(pending(env)).toEqual([name!]);
	// The refusal is said at a stop even after another failure replaced the sender's notice of it, once.
	writeFailure(env, "elsewhere answered 500");
	expect(queue(stopped(root), env).notices).toEqual([
		"quest: elsewhere answered 500",
		expect.stringContaining(`${URL_}/ingest refused this host's token, so it sends no session records`),
	]);
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
	configureIngest(env, URL_, "fresh");
	const copy = readFileSync(join(dir, name!), "utf8");
	await sendPass(later.deps);
	expect(later.uploads.map((upload) => upload.token)).toEqual(["Bearer fresh"]);
	expect(pending(env)).toEqual([]);
	configureIngest(env, URL_, "secret");
	writeFileSync(join(dir, name!), copy);
	aged(later.clock.now - ROUTING_AGE - 1000);
	await sendPass(later.deps);
	expect(pending(env)).toEqual([]);
});

test("an ingest 422 for one repository's coverage drops only its group and keeps the token", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	const root = checkout();
	queue(stopped(root), env);
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	queue({ ...stopped(other), session: "s2" }, env);
	const sessions = [session("s1", "quest/m0/a"), session("s2", "main", { repositories: ["acme/other"] })];
	const { deps, asked } = sender(env, 200, sessions, undefined, ["acme/proj", "acme/other"]);
	const worker = deps.fetch;
	const stored: number[] = [];
	deps.fetch = (async (input, init) => {
		if (!String(input).endsWith("/ingest/records")) return worker(input, init);
		const { repositoryId } = JSON.parse(String(init?.body)) as RecordUpload;
		if (repositoryId === 1002) return Response.json({ error: "not admitted here" }, { status: 422 });
		stored.push(repositoryId);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	expect(stored).toEqual([1001]);
	expect(asked).toEqual(["Bearer static"]);
	expect(pending(env)).toHaveLength(0);
	// The token still sends: a later stop queues, which a refused one would not.
	expect(queue({ ...stopped(root), session: "s3" }, env)).toEqual({
		queued: true,
		notices: [expect.stringContaining("refused acme/other (422)")],
	});
});

test("a refused ingest post drops only its own sessions", async () => {
	const ingestEnv = () => {
		const env = home();
		env.QUEST_INGEST_URL = URL_;
		env.QUEST_INGEST_TOKEN = "static";
		return env;
	};
	const sessions = [
		session("s1", "quest/m0/a", { files: [transcript()] }),
		session("s2", "fix/sub", { parent: "s1", files: [transcript()] }),
	];
	// One session's post, sized first, sets a limit that fits one record and not two.
	const probe = ingestEnv();
	queue(stopped(checkout()), probe);
	const sized = sender(probe, 200, [sessions[0]!]);
	let one = 0;
	const probeWorker = sized.deps.fetch;
	sized.deps.fetch = (async (input, init) => {
		if (!String(input).endsWith("/ingest/records")) return probeWorker(input, init);
		one = Buffer.byteLength(String(init?.body));
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(sized.deps);
	expect(one).toBeGreaterThan(0);

	const env = ingestEnv();
	const root = checkout();
	queue(stopped(root), env);
	const { deps } = sender(env, 200, sessions);
	const worker = deps.fetch;
	const posted: string[] = [];
	deps.fetch = (async (input, init) => {
		if (String(input) !== ENDPOINT) return worker(input, init);
		const body = JSON.parse(String(init?.body));
		const sessions = body.records.map((r: { session: string }) => r.session);
		posted.push(...sessions);
		return sessions.includes("s1") ? new Response("bad record", { status: 400 }) : Response.json({ rows: {} });
	}) as typeof fetch;
	const records = INGEST.records as { limit: number };
	const limit = records.limit;
	records.limit = one + 128;
	let sent: Awaited<ReturnType<typeof sendPass>>;
	try {
		sent = await sendPass(deps);
	} finally {
		records.limit = limit;
	}
	expect(posted.sort()).toEqual(["s1", "s2"]);
	expect(sent).toEqual([expect.objectContaining({ records: 1, refused: false })]);
	expect(pending(env)).toEqual([]);
	expect(queue({ ...stopped(root), session: "s3" }, env).notices).toEqual([
		expect.stringMatching(/claude session s1 was not stored and moved to .*answered 400: bad record$/),
	]);
	expect(quarantined(env)).toEqual({ s1: `${ENDPOINT} answered 400: bad record` });
});

test("a wedged initial scan spends only its share and backs off independently", async () => {
	const env = home();
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	queue(stopped(checkout()), env);
	queue(
		{
			harness: "claude",
			session: "wedged",
			cwd: other,
			start: Date.parse("2026-11-06T11:00:00Z"),
			branch: "main",
			pull: null,
		},
		env,
	);
	const pass = sender(env, 200, [], undefined, ["acme/proj", "acme/other"]);
	const timeouts: number[] = [];
	pass.deps.sessions = async (_, __, only, options) => {
		const timeout = options!.timeout!;
		timeouts.push(timeout);
		if (only?.roots.includes("wedged")) {
			pass.clock.now += timeout;
			throw new Error("scan wedged");
		}
		return [session("s1", "main")];
	};
	await expect(sendPass(pass.deps)).rejects.toThrow("acme/other to");
	expect(timeouts).toEqual([TOKEN_MAX_TIMEOUT / 2, TOKEN_MAX_TIMEOUT / 2]);
	expect(parseUpload(pass.uploads[0]!.body).repositoryId).toBe(1001);
	expect(pending(env)).toHaveLength(1);
	expect(nextRetry(env, pass.clock.now)).toBe(pass.clock.now + pass.deps.interval);
	expect(await sendPass(pass.deps)).toEqual([]);
	pass.clock.now += pass.deps.interval;
	pass.deps.sessions = async (_, __, ___, options) => {
		expect(options?.timeout).toBe(TOKEN_MAX_TIMEOUT);
		return [session("wedged", "main", { repositories: ["acme/other"] })];
	};
	await sendPass(pass.deps);
	expect(pending(env)).toEqual([]);
	expect(nextRetry(env, pass.clock.now)).toBeNull();
});
