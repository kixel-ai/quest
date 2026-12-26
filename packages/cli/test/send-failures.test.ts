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
import { heartbeat, postIngest, sendPass } from "../src/telemetry/send";
import type { Session } from "../src/telemetry/sessions";
import { configureIngest } from "./kixel-fakes";
import {
	checkout,
	clockOf,
	ENDPOINT,
	flushing,
	home,
	pending,
	remembered,
	sender,
	session,
	stopped,
	transcript,
	URL_,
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
		[],
		["acme/proj", "acme/other"],
	);
	expect(await sendPass(refusing.deps)).toHaveLength(1);
	expect(refusing.uploads).toHaveLength(1);
	expect(pending(env)).toHaveLength(2);
});

test.each([`${URL_}/ingest/repositories`, ENDPOINT, `${URL_}/ingest/heartbeats`])(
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
		await sendPass({ ...deps, sessions: () => [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")] });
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

test.each([`${URL_}/ingest/repositories`, ENDPOINT, `${URL_}/ingest/heartbeats`, "https://api.github.com/"])(
	"a request to %s that never answers ends the pass, releasing its lock and keeping the queue",
	async (path) => {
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
	},
);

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
	const others = sender(
		env,
		200,
		[session("s2", "main", { repositories: ["acme/other"] })],
		undefined,
		[],
		["acme/proj", "acme/other"],
	);
	expect(await sendPass(others.deps)).toHaveLength(1);
	expect(others.windows).toEqual([new Date("2026-11-06T11:00:00Z")]);
	// Once its wait ends, the first group is tried again and sent.
	failing.clock.now += 60_000;
	const fixed = sender(env, 200, [session("s1", "quest/m0/a")]);
	expect(await sendPass(fixed.deps)).toHaveLength(1);
	expect(fixed.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

/** Each quarantined session's refusal, by session. */
const quarantined = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "quarantine");
	if (!existsSync(dir)) return {};
	return Object.fromEntries(
		readdirSync(dir).map((name) => {
			const { item, reason } = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
				item: RecordUpload;
				reason: string;
			};
			return [item.records[0]!.session, reason];
		}),
	);
};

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
	const { deps, asked } = sender(env, 200, sessions, undefined, [], ["acme/proj", "acme/other"]);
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

test("ingest record posts fill up to the size limit exactly, leave out only a record over it alone, and split a refused post down to the records refused", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	queue(stopped(checkout()), env);
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const worker = deps.fetch;
	let upload: RecordUpload | undefined;
	deps.fetch = (async (input, init) => {
		if (String(input) === `${URL_}/ingest/repositories`) return worker(input, init);
		upload = JSON.parse(String(init?.body));
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	const one = upload!;
	expect(one.records).toHaveLength(1);
	// A second session of the same size.
	const two = {
		...one,
		records: [one.records[0]!, { ...one.records[0]!, session: one.records[0]!.session!.replace("s1", "s2") }],
	};
	const sizes: number[] = [];
	const fetch = (async (_input, init) => {
		sizes.push(Buffer.byteLength(String(init?.body)));
		return Response.json({ rows: {} });
	}) as typeof globalThis.fetch;
	const exact = (body: RecordUpload) => Buffer.byteLength(JSON.stringify(body));
	const post = (body: RecordUpload, limit: number) =>
		postIngest(fetch, `${URL_}/ingest/records`, "static", body, limit);
	expect((await post(one, exact(one))).refused.size).toBe(0);
	expect((await post(two, exact(two))).refused.size).toBe(0);
	expect(sizes).toEqual([exact(one), exact(two)]);
	sizes.length = 0;
	// One byte less splits the pair, and leaves out a record that alone is over it.
	expect((await post(two, exact(two) - 1)).refused.size).toBe(0);
	expect(sizes).toEqual([exact(one), exact(one)]);
	const over = await post(one, exact(one) - 1);
	expect([over.response, over.refused.size]).toEqual([null, 1]);
	expect(sizes).toHaveLength(2);

	// A post refused for good drops only its own records: the ones after it still post. A failure a retry may fix stops
	// them, and is the answer, so the whole group is retried.
	const three = {
		...two,
		records: [...two.records, { ...one.records[0]!, session: one.records[0]!.session!.replace("s1", "s3") }],
	};
	const answers = (statuses: number[]) => {
		const sent: number[] = [];
		const fetch = (async () => {
			const status = statuses[sent.length]!;
			sent.push(status);
			return new Response("{}", { status });
		}) as unknown as typeof globalThis.fetch;
		return { sent, fetch };
	};
	const refused = answers([200, 400, 200]);
	const settled = await postIngest(refused.fetch, `${URL_}/ingest/records`, "static", three, exact(one));
	expect(refused.sent).toEqual([200, 400, 200]);
	expect(settled.response?.status).toBe(200);
	expect([...settled.refused]).toEqual([[three.records[1]!, `${ENDPOINT} answered 400: {}`]]);
	const revoked = answers([200, 422, 200]);
	const halted = await postIngest(revoked.fetch, ENDPOINT, "static", three, exact(one));
	expect(revoked.sent).toEqual([200, 422]);
	expect(halted.response?.status).toBe(422);
	const failing = answers([400, 503, 200]);
	const retried = await postIngest(failing.fetch, `${URL_}/ingest/records`, "static", three, exact(one));
	expect(failing.sent).toEqual([400, 503]);
	expect(retried.response?.status).toBe(503);
	// With every post refused, nothing was stored.
	const all = await postIngest(answers([413, 400, 400]).fetch, `${URL_}/ingest/records`, "static", three, exact(one));
	expect(all.response).toBeNull();
	expect(all.refused.size).toBe(3);

	// In one post, any set of refused records is found alone, and every other is stored exactly once.
	const many = {
		...one,
		records: Array.from({ length: 7 }, (_, i) => ({ ...one.records[0]!, session: `s${i}` })),
	};
	for (let poison = 0; poison < 2 ** many.records.length; poison++) {
		const bad = new Set(many.records.filter((_, i) => poison & (1 << i)).map((r) => r.session));
		const landed: string[] = [];
		const store = (async (_input, init) => {
			const sessions = (JSON.parse(String(init?.body)) as RecordUpload).records.map((r) => r.session!);
			if (sessions.some((s) => bad.has(s))) return new Response("poison", { status: 400 });
			landed.push(...sessions);
			return Response.json({ rows: {} });
		}) as typeof globalThis.fetch;
		const { response, refused } = await postIngest(store, ENDPOINT, "static", many);
		expect([...refused.keys()].map((r) => r.session)).toEqual([...bad]);
		expect(landed).toEqual(many.records.map((r) => r.session!).filter((s) => !bad.has(s)));
		expect(response === null).toBe(landed.length === 0);
	}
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
		if (String(input).endsWith("/ingest/records")) one = Buffer.byteLength(String(init?.body));
		return String(input) === `${URL_}/ingest/repositories` ? probeWorker(input, init) : Response.json({ rows: {} });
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
		if (String(input) === `${URL_}/ingest/repositories`) return worker(input, init);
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
	expect(remembered(env)).toEqual(["s1"]);
	expect(sent).toEqual([expect.objectContaining({ records: 1, refused: false })]);
	expect(pending(env)).toEqual([]);
	expect(queue({ ...stopped(root), session: "s3" }, env).notices).toEqual([
		expect.stringMatching(/claude session s1 was not stored and moved to .*answered 400: bad record$/),
	]);
	expect(quarantined(env)).toEqual({ s1: `${ENDPOINT} answered 400: bad record` });
});

test("a pass whose every record is refused still remembers its sessions, reading their PRs again from where it did", async () => {
	const env = home();
	const root = checkout();
	queue({ ...stopped(root), session: "sent" }, env);
	const sent = session("sent", "fix/late", { files: [transcript()] });
	await sendPass(sender(env, 200, [sent]).deps);
	expect(remembered(env)).toEqual(["sent"]);
	const cursors = join(env.XDG_STATE_HOME!, "quest", "records", "read");
	const read = () => readdirSync(cursors).map((name) => readFileSync(join(cursors, name), "utf8"));
	const before = read();

	// The sent session's PR opens, in a pass whose own session is refused.
	queue(stopped(root), env);
	const refusedOne = session("s1", "fix/none", { files: [transcript()] });
	const late = {
		number: 9,
		html_url: "https://github.com/acme/proj/pull/9",
		title: "Late",
		head: { ref: "fix/late", repo: { full_name: "acme/proj" } },
		state: "open",
		draft: true,
		merged_at: null,
		created_at: "2026-11-06T10:10:00Z",
		updated_at: "2026-11-06T12:30:00Z",
		closed_at: null,
		body: "",
	};
	clockOf(env).now += 60 * 60_000;
	const refusing = sender(env, 400, [sent, refusedOne], undefined, [late]);
	expect(await sendPass(refusing.deps)).toEqual([]);
	expect(Object.keys(quarantined(env))).toEqual(["s1"]);
	expect(remembered(env).sort()).toEqual(["s1", "sent"]);
	expect(pending(env)).toHaveLength(1);
	expect(read()).toEqual(before);
	// The next pass resends the one whose PR opened.
	const next = sender(env, 200, [sent, refusedOne], undefined, [late]);
	await sendPass(next.deps);
	expect(parseUpload(next.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["sent", [9]]]);
	expect(read()).not.toEqual(before);
});
