// Sessions sent again once token-max can price them.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload } from "@kixel-ai/quest-core/record";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";
import { flushReviews, queueMerge } from "../src/review/queue";
import { ROUTING_AGE } from "../src/review/routing";
import { Interrupted } from "../src/sys/interrupt";
import { enqueue, flushRequest, type Pending, queue, refuse } from "../src/telemetry/queue";
import {
	BACKOFF_START,
	HEARTBEAT_INTERVAL,
	heartbeat,
	nextRetry,
	type SendDependencies,
	sendPass,
} from "../src/telemetry/send";
import { type Session, TOKEN_MAX_TIMEOUT } from "../src/telemetry/sessions";
import { tempDir } from "./fixture";
import {
	checkout,
	ENDPOINT,
	forkOfAcme,
	home,
	pending,
	pricesResponse,
	quarantined,
	remembered,
	sender,
	session,
	stopped,
	transcript,
	URL_,
	unpriced,
} from "./send-fixture";

/** Each remembered session's kept file, by session. */
const rememberedFiles = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	return new Map(
		readdirSync(dir)
			.flatMap((group) => readdirSync(join(dir, group)).map((name) => join(dir, group, name)))
			.map((path) => {
				const kept = JSON.parse(readFileSync(path, "utf8")) as { pending: Pending; incomplete?: string };
				return [kept.pending.session, kept] as const;
			}),
	);
};

const OLD_CATALOG = "00000000000000aa";
const NEW_CATALOG = "00000000000000bb";
const repriced = (s: Session): Session => {
	const { unpricedCodes: _, ...model } = s.models[0]!;
	return {
		...s,
		models: [{ ...model, model: "new-model", cost: 3, complete: true }],
		catalogRevision: NEW_CATALOG,
		cost: 3,
		complete: true,
	};
};

test("a session priced incompletely is sent again once per new token-max, keeping its stop's review and rules", async () => {
	const env = home();
	const root = checkout();
	const start = Date.parse("2026-11-06T10:00:00Z");
	const review = {
		harness: "claude",
		session: "rev",
		cwd: root,
		start,
		branch: "quest/m0/a",
		role: "reviewing" as const,
	};
	queue({ ...review, pull: "https://github.com/acme/proj/pull/7" }, env);
	queue({ ...stopped(root), session: "stuck" }, env);
	queue({ ...stopped(root), session: "exact" }, env);
	const files = { rev: [transcript()], stuck: [transcript()], exact: [transcript()] };
	const at = (id: keyof typeof files, tail = "kix-review/1") => session(id, tail, { files: files[id] });
	const old = [unpriced(at("rev")), unpriced(at("stuck", "quest/m0/a")), at("exact", "quest/m0/a")];
	const sent = (pass: ReturnType<typeof sender>) =>
		pass.uploads.flatMap((u) =>
			parseUpload(u.body).records.map((r) => [r.session, r.role, r.pulls, r.cost, r.complete]),
		);

	const first = sender(env, 200, old);
	await sendPass(first.deps);
	expect(pending(env)).toEqual([]);
	// Each record names why token-max left it unpriced and the catalog that priced it.
	expect(
		first.uploads
			.flatMap((u) => parseUpload(u.body).records)
			.map((r) => [r.session, r.catalogRevision, r.models.map((m) => m.unpricedCodes)])
			.sort(),
	).toEqual([
		["exact", undefined, [undefined]],
		["rev", OLD_CATALOG, [["missing_catalog_rate"]]],
		["stuck", OLD_CATALOG, [["missing_catalog_rate"]]],
	]);
	// The exact session needs nothing; every incomplete one keeps its whole stop and the token-max that priced it.
	const kept = rememberedFiles(env);
	expect([...kept.keys()].sort()).toEqual(["rev", "stuck"]);
	expect(kept.get("rev")).toMatchObject({
		incomplete: "0.1.0",
		pending: { reviewed: { pull: "https://github.com/acme/proj/pull/7", branch: "quest/m0/a", role: "reviewing" } },
	});
	for (const each of kept.values()) expect(each.pending.rules).toBeString();

	// The same token-max sends nothing again.
	const same = sender(env, 200, old);
	await sendPass(same.deps);
	expect(same.uploads).toEqual([]);

	// A new one requeues each once: the review keeps its PR and role, priced exactly now, and is forgotten.
	const fresh = [repriced(at("rev")), unpriced(at("stuck", "quest/m0/a")), at("exact", "quest/m0/a")];
	const upgraded = sender(env, 200, fresh);
	upgraded.deps.pricingKey = async () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(sent(upgraded).sort()).toEqual([
		["rev", "reviewing", [7], 3, true],
		["stuck", "implementing", [], 0, false],
	]);
	expect(upgraded.windows).toEqual([new Date(start)]);
	expect(pending(env)).toEqual([]);
	const after = rememberedFiles(env);
	expect([...after.keys()].sort()).toEqual(["stuck"]);
	expect(after.get("stuck")).toMatchObject({ incomplete: "0.2.0" });

	// Still incomplete under it, they are not retried on every pass.
	const again = sender(env, 200, fresh);
	again.deps.pricingKey = async () => "0.2.0";
	await sendPass(again.deps);
	expect(again.uploads).toEqual([]);

	// The server's catalog changing under the same token-max requeues them once too, each pass using one catalog.
	for (const [body, uploads] of [
		["one", 1],
		["one", 0],
		["two", 1],
		["two", 0],
	] as const) {
		const refreshed = sender(env, 200, fresh);
		const reads = servePrices(refreshed.deps, (init) => pricesResponse(body, init));
		refreshed.deps.pricingKey = async ({ digest }) => `0.2.0 ${digest}`;
		const priced: string[] = [];
		const window = refreshed.deps.sessions;
		refreshed.deps.sessions = async (prices, since, only) => {
			priced.push(readFileSync(prices.path, "utf8"));
			return window(prices, since, only);
		};
		await sendPass(refreshed.deps);
		expect(refreshed.uploads).toHaveLength(uploads);
		expect(new Set(priced)).toEqual(new Set(uploads ? [body] : []));
		expect(reads.count).toBe(1);
	}
});

/** Answer `deps`' price requests with `answer`, counting them. */
function servePrices(deps: SendDependencies, answer: (init?: RequestInit) => Response): { count: number } {
	const reads = { count: 0 };
	const others = deps.fetch;
	deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input) !== URL_ + INGEST_PRICES) return others(input, init);
		reads.count++;
		return answer(init);
	}) as typeof fetch;
	return reads;
}

test("a pass that cannot fetch a first catalog keeps its records queued, and one with a cached catalog sends them", async () => {
	const env = home();
	const root = checkout();
	const down = () => new Response("down", { status: 503 });
	queue(stopped(root), env);
	const pass = sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))]);
	const online = pass.deps.fetch;
	servePrices(pass.deps, down);
	await expect(sendPass(pass.deps)).rejects.toThrow("/ingest/prices answered HTTP 503");
	expect([pass.uploads.length, pass.windows.length, pending(env).length]).toEqual([0, 0, 1]);

	pass.clock.now += BACKOFF_START;
	pass.deps.fetch = online;
	await sendPass(pass.deps);
	expect(pass.uploads).toHaveLength(1);

	queue(stopped(root), env);
	servePrices(pass.deps, down);
	const lines: string[] = [];
	await sendPass(pass.deps, (line) => lines.push(line));
	expect(pass.uploads).toHaveLength(2);
	expect(lines).toEqual([expect.stringContaining("pricing with the cached catalog")]);
});

test("a refused token fetches no catalog to reprice with until it changes", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const pass = sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))]);
	await sendPass(pass.deps);
	refuse(env, `${URL_}/ingest`, "secret");
	const reads = servePrices(pass.deps, () => new Response("", { status: 401 }));
	await sendPass(pass.deps);
	expect(reads.count).toBe(0);
	expect(remembered(env)).toEqual(["s1"]);
});

test("automatic repricing keeps archived rollouts until attribution expires", async () => {
	const env = home();
	const root = checkout();
	const dir = tempDir();
	mkdirSync(join(dir, "sessions"));
	mkdirSync(join(dir, "archived_sessions"));
	const path = join(dir, "sessions", "rollout-old.jsonl");
	const archive = join(dir, "archived_sessions", "rollout-old.jsonl");
	writeFileSync(path, readFileSync(transcript()));
	const sessions = (file: string) => [unpriced(session("s1", "quest/m0/a", { files: [file] }))];
	queue(stopped(root), env);
	await sendPass(sender(env, 200, sessions(path)).deps);
	renameSync(path, archive);
	const next = sender(env, 200, sessions(archive));
	next.deps.pricingKey = async () => "new";
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	next.clock.now += ROUTING_AGE;
	next.deps.pricingKey = async () => "newer";
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	expect(remembered(env)).toEqual([]);
});

test("a heartbeat names a session once, not again for its repricing", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const s = session("s1", "quest/m0/a", { files: [transcript()] });
	const first = sender(env, 200, [unpriced(s)]);
	await sendPass(first.deps);
	await heartbeat(first.deps);
	expect(first.beats[0]!.body.ended.map((e) => e.session)).toEqual(["s1"]);
	const upgraded = sender(env, 200, [repriced(s)]);
	upgraded.deps.pricingKey = async () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(upgraded.uploads).toHaveLength(1);
	upgraded.clock.now += HEARTBEAT_INTERVAL;
	await heartbeat(upgraded.deps);
	expect(upgraded.beats[0]!.body.ended).toEqual([]);
});

test("a session an older quest kept only until its PR opened is forgotten, not resent or reported", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const s = unpriced(session("s1", "quest/m0/a", { files: [transcript()] }));
	await sendPass(sender(env, 200, [s]).deps);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	const [path] = readdirSync(dir).flatMap((group) =>
		readdirSync(join(dir, group)).map((name) => join(dir, group, name)),
	);
	const { incomplete: _, ...older } = JSON.parse(readFileSync(path!, "utf8"));
	writeFileSync(path!, JSON.stringify({ ...older, waiting: [] }));
	const next = sender(env, 200, [s]);
	next.deps.pricingKey = async () => "0.2.0";
	expect(await sendPass(next.deps)).toEqual([]);
	expect([next.uploads, pending(env), remembered(env)]).toEqual([[], [], []]);
});

test("a broken pricing index or version probe reports failure without blocking queued uploads", async () => {
	const env = home();
	const root = checkout();
	const sent = sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))]);
	queue(stopped(root), env);
	await sendPass(sent.deps);
	const stray = join(env.XDG_STATE_HOME!, "quest", "records", "remembered", "bad");
	mkdirSync(stray);
	writeFileSync(join(stray, "bad.json"), "{}");
	queue(stopped(root), env);
	await expect(sendPass(sent.deps)).rejects.toThrow("holds no remembered session");
	expect(sent.uploads).toHaveLength(2);
	rmSync(stray, { recursive: true });
	sent.deps.pricingKey = async () => {
		throw new Error("version failed");
	};
	queue(stopped(root), env);
	await expect(sendPass(sent.deps)).rejects.toThrow("version failed");
	expect(sent.uploads).toHaveLength(3);
	expect(pending(env)).toEqual([]);
});

test("an interrupted token-max version probe stops the pass and keeps its records queued", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const pass = sender(env, 200, [session("s1", "quest/m0/a")]);
	pass.deps.pricingKey = async () => {
		throw new Interrupted("SIGTERM");
	};
	await expect(sendPass(pass.deps)).rejects.toBeInstanceOf(Interrupted);
	expect(pass.uploads).toEqual([]);
	expect(pending(env)).toHaveLength(1);
});

test("an incomplete session whose transcript is gone is forgotten, not queued, on a token-max upgrade", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const file = transcript();
	await sendPass(sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [file] }))]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	rmSync(file);
	const upgraded = sender(env, 200, []);
	upgraded.deps.pricingKey = async () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(upgraded.uploads).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(remembered(env)).toEqual([]);
});

test("a session whose unpriced record is refused is not remembered, while its stored sub-agent's still is", async () => {
	for (const child of [false, true]) {
		const env = home();
		queue(stopped(checkout()), env);
		const sessions = [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))];
		if (child) sessions.push(unpriced(session("sub", "quest/m0/a", { parent: "s1", files: [transcript()] })));
		const pass = sender(env, 200, sessions);
		const answer = pass.deps.fetch;
		pass.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
			String(input) === ENDPOINT && String(init?.body).includes('"session":"s1"')
				? new Response("bad record", { status: 400 })
				: answer(input, init)) as typeof fetch;
		await sendPass(pass.deps);
		expect(Object.keys(quarantined(env))).toEqual(["s1"]);
		expect(remembered(env)).toEqual(child ? ["s1"] : []);
	}
});

test("a remembered session waits for the server it was sent to", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const s = session("s1", "quest/m0/a", { files: [transcript()] });
	await sendPass(sender(env, 200, [unpriced(s)]).deps);

	const other = sender(env, 200, [repriced(s)]);
	other.deps.env = { ...env, QUEST_INGEST_URL: "https://other.example", QUEST_INGEST_TOKEN: "other" };
	other.deps.pricingKey = async () => "0.2.0";
	expect(await sendPass(other.deps)).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(remembered(env)).toEqual(["s1"]);

	const back = sender(env, 200, [repriced(s)]);
	back.deps.pricingKey = async () => "0.2.0";
	await sendPass(back.deps);
	expect(back.uploads).toHaveLength(1);
	expect(remembered(env)).toEqual([]);
});

test.each(["priced", "unpriced", "gone"])(
	"a stop reunited with its review's settles under its own group: %s",
	async (then) => {
		const env = home();
		const root = checkout();
		const s = session("rev", "fix/y", { files: [transcript()] });
		const review = (pull: string | null) =>
			queue(
				{ harness: "claude", session: "rev", cwd: root, start: s.start, pull, branch: "fix/y", role: "reviewing" },
				env,
			);
		review(null);
		await sendPass(sender(env, 200, [unpriced(s)]).deps);
		expect(remembered(env)).toEqual(["rev"]);

		// Resumed once its checkout pushes to a fork, its review records on a PR, in a group of its own.
		review(null);
		execFileSync("git", ["-C", root, "remote", "set-url", "--push", "origin", "https://github.com/me/proj.git"]);
		review("https://github.com/acme/proj/pull/8");
		const sent = sender(env, 200, { priced: [repriced(s)], unpriced: [unpriced(s)], gone: [] }[then]!);
		forkOfAcme(sent.deps);
		await sendPass(sent.deps);
		if (then === "gone") await sendPass(sent.deps);
		expect(pending(env)).toEqual([]);
		expect(sent.uploads).toHaveLength(then === "gone" ? 0 : 1);
		// At most one copy is kept, the one naming the PR.
		expect(remembered(env)).toEqual(then === "unpriced" ? ["rev"] : []);
		if (then === "unpriced")
			expect(rememberedFiles(env).get("rev")!.pending).toMatchObject({
				pushed: "me/proj",
				reviewed: { pull: "https://github.com/acme/proj/pull/8" },
			});
	},
);

/** Start with an incomplete upload whose heartbeat has already gone out. */
async function history() {
	const env = home();
	const root = checkout();
	const old = unpriced(session("old", "main", { files: [transcript()] }));
	const fresh = session("fresh", "main", { start: old.start + 60_000 });
	queue({ ...stopped(root), session: "old" }, env);
	const first = sender(env, 200, [old]);
	await sendPass(first.deps);
	await heartbeat(first.deps);
	const pass = sender(env, 200, [old, fresh]);
	pass.deps.pricingKey = async () => "upgraded";
	const addFresh = () =>
		queue({ harness: "claude", session: "fresh", cwd: root, start: fresh.start, branch: "main", pull: null }, env);
	return { env, pass, old, fresh, addFresh };
}

test("a historical timeout leaves a fresh window untouched and the two backoffs recover independently", async () => {
	const { env, pass, old, fresh, addFresh } = await history();
	addFresh();
	const read = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, only, options) => {
		const rows = await read(prices, since, only);
		if (only?.roots.includes("old")) {
			expect(pass.uploads).toHaveLength(1);
			expect(options?.timeout).toBe(TOKEN_MAX_TIMEOUT - 1000);
			throw new Error("historical timeout");
		}
		pass.clock.now += 1000;
		return rows;
	};
	await expect(sendPass(pass.deps)).rejects.toThrow("historical timeout");
	expect(pass.windows).toEqual([new Date(fresh.start), new Date(old.start)]);
	expect(pending(env)).toEqual([]);
	expect(rememberedFiles(env).get("old")?.incomplete).toBe("0.1.0");
	const retry = pass.clock.now + BACKOFF_START;
	expect(nextRetry(env, pass.clock.now)).toBe(retry);
	addFresh();
	await sendPass({ ...pass.deps, sessions: read });
	expect(pass.selections).toEqual([["fresh"], ["old"], ["fresh"]]);
	pass.clock.now += 1000;
	addFresh();
	await expect(
		sendPass({
			...pass.deps,
			sessions: async () => {
				throw new Error("fresh timeout");
			},
		}),
	).rejects.toThrow("fresh timeout");
	const freshRetry = pass.clock.now + BACKOFF_START;
	expect(nextRetry(env, pass.clock.now)).toBe(retry);
	pass.clock.now = retry;
	await sendPass({ ...pass.deps, sessions: read });
	expect(rememberedFiles(env).get("old")?.incomplete).toBe("upgraded");
	expect(nextRetry(env, pass.clock.now)).toBe(freshRetry);
	expect(pending(env)).toHaveLength(1);
	pass.clock.now = freshRetry;
	await sendPass({ ...pass.deps, sessions: read });
	expect(nextRetry(env, pass.clock.now)).toBeNull();
	expect(pending(env)).toEqual([]);
	pass.clock.now += HEARTBEAT_INTERVAL;
	await heartbeat(pass.deps);
	expect(pass.beats[0]!.body.ended.map((e) => e.session)).toEqual(["fresh"]);
});

test("legacy resends and retried historical stops cannot widen fresh unreadable retries", async () => {
	const { env, pass, old, fresh, addFresh } = await history();
	addFresh();
	const initial = sender(env, 200, [{ ...fresh, skippedLines: 1 }]);
	await sendPass(initial.deps);
	initial.clock.now += HEARTBEAT_INTERVAL;
	await heartbeat(initial.deps);
	expect(initial.beats[0]!.body.ended.map((e) => e.session)).toEqual(["fresh"]);
	const legacy = rememberedFiles(env).get("old")!.pending;
	const retried = { ...legacy, queued: "legacy", resent: true as const, retriedRead: true };
	enqueue(env, retried);
	enqueue(env, { ...legacy, queued: "older", session: "older", start: old.start - 60_000, resent: true });
	const read = pass.deps.sessions;
	pass.deps.sessions = async (p, s, o) => [...(await read(p, s, o))!, session("older", "main")];
	await sendPass(pass.deps);
	expect(pass.windows).toEqual([new Date(fresh.start), new Date(old.start - 60_000)]);
	expect(pass.selections.map((ids) => [...ids].sort())).toEqual([["fresh"], ["old", "older"]]);
	expect(pending(env)).toEqual([]);
	pass.clock.now += HEARTBEAT_INTERVAL;
	await heartbeat(pass.deps);
	expect(pass.beats[0]!.body.ended).toEqual([]);
});

test.each(["422", "unlisted", "unreadable"])(
	"historical %s settles in place after at most one read retry",
	async (kind) => {
		const { env, pass, old } = await history();
		const attempt = sender(env, kind === "422" ? 422 : 200, kind === "unlisted" ? [] : [{ ...old, skippedLines: 1 }]);
		attempt.deps.pricingKey = pass.deps.pricingKey;
		rmSync(flushRequest(env), { force: true });
		await sendPass(attempt.deps);
		expect(pending(env)).toEqual([]);
		if (kind !== "422") {
			expect(existsSync(flushRequest(env))).toBe(true);
			expect(rememberedFiles(env).get("old")).toMatchObject({
				retriedRead: true,
				incomplete: kind === "unlisted" ? "0.1.0" : "upgraded",
			});
			await sendPass({ ...pass.deps, sessions: async () => (kind === "unlisted" ? [] : [repriced(old)]) });
		}
		expect(remembered(env)).toEqual([]);
		await sendPass(pass.deps);
		expect(pass.windows).toEqual([]);
	},
);

test.each(["interrupted", "transient"])(
	"an %s historical upload can restart without advancing its price",
	async (kind) => {
		const { env, pass, old } = await history();
		const failed = sender(env, () => {
			if (kind === "interrupted") throw new Interrupted("SIGTERM");
			return 500;
		}, [old]);
		failed.deps.pricingKey = pass.deps.pricingKey;
		if (kind === "interrupted") await expect(sendPass(failed.deps)).rejects.toBeInstanceOf(Interrupted);
		else await expect(sendPass(failed.deps)).rejects.toThrow("answered 500");
		expect(rememberedFiles(env).get("old")?.incomplete).toBe("0.1.0");
		expect(pending(env)).toEqual([]);
		if (kind === "transient") pass.clock.now += BACKOFF_START;
		await sendPass(pass.deps);
		expect(pass.uploads).toHaveLength(1);
		expect(rememberedFiles(env).get("old")?.incomplete).toBe("upgraded");
	},
);

test("a token refusal clears record backoffs in both lanes, including groups yet to be read", async () => {
	const { env, pass, addFresh } = await history();
	addFresh();
	await expect(
		sendPass({
			...pass.deps,
			sessions: async () => {
				throw new Error("timeout");
			},
		}),
	).rejects.toThrow("timeout");
	expect(nextRetry(env, pass.clock.now)).toBe(pass.clock.now + BACKOFF_START);
	const old = rememberedFiles(env).get("old")!.pending;
	enqueue(env, { ...old, prefix: "other/", queued: "other", session: "other" });
	const refusing = sender(env, 401, [session("other", "main")]);
	await sendPass(refusing.deps);
	expect(refusing.uploads).toHaveLength(1);
	expect(nextRetry(env, pass.clock.now)).toBeNull();
	expect(pending(env)).toHaveLength(2);
	expect(rememberedFiles(env).get("old")?.incomplete).toBe("0.1.0");
});

test("a stale legacy resend cannot overwrite a resumed review's new PR attribution", async () => {
	const { env, pass, old } = await history();
	const stop = rememberedFiles(env).get("old")!.pending;
	enqueue(env, { ...stop, queued: "legacy", resent: true, start: old.start - 60_000 });
	enqueue(env, {
		...stop,
		queued: "resumed",
		reviewed: { pull: "https://github.com/acme/proj/pull/7", branch: "main", role: "reviewing" },
	});
	await expect(
		sendPass({
			...pass.deps,
			sessions: async () => {
				throw new Interrupted("SIGTERM");
			},
		}),
	).rejects.toBeInstanceOf(Interrupted);
	expect(pending(env)).toHaveLength(2);
	expect(rememberedFiles(env).get("old")?.incomplete).toBe("0.1.0");
	await sendPass(pass.deps);
	expect(pass.windows).toEqual([new Date(old.start)]);
	expect(parseUpload(pass.uploads[0]!.body).records[0]).toMatchObject({ role: "reviewing", pulls: [7] });
	expect(rememberedFiles(env).get("old")?.pending.reviewed?.pull).toEndWith("/7");
	expect(pending(env)).toEqual([]);
});

test.each(["legacy", "remembered", "merged"])(
	"a resumed review with a new push remote retires its %s copy",
	async (kind) => {
		const { env, pass, old } = await history();
		const before = rememberedFiles(env).get("old")!.pending;
		const resumed = {
			...before,
			queued: "resumed",
			pushed: "acme/other",
			reviewed: { pull: "https://github.com/acme/proj/pull/7", branch: "main", role: "reviewing" as const },
		};
		if (kind === "legacy") enqueue(env, { ...before, queued: "older", resent: true });
		enqueue(env, resumed);
		if (kind === "merged") {
			// Both routes were remembered independently by a previous version of the sender.
			const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
			const folder = join(dir, readdirSync(dir)[0]!);
			const file = join(folder, readdirSync(folder)[0]!);
			const older = readFileSync(file);
			await sendPass(sender(env, 200, [old]).deps);
			writeFileSync(file, older);
			expect(remembered(env)).toEqual(["old", "old"]);
		}
		await sendPass(pass.deps);
		await sendPass(pass.deps);
		expect(pass.uploads).toHaveLength(1);
		expect(parseUpload(pass.uploads[0]!.body).records[0]).toMatchObject({ role: "reviewing", pulls: [7] });
		expect(pending(env)).toEqual([]);
		expect(remembered(env)).toEqual(["old"]);
		expect(rememberedFiles(env).get("old")?.pending.reviewed?.pull).toEndWith("/7");
	},
);

test("a historical parent cannot overwrite the rules on its child's own fresh stop", async () => {
	const { env, pass, old } = await history();
	const parent = rememberedFiles(env).get("old")!.pending;
	const child = session("child", "main", { parent: "old" });
	const grandchild = session("grandchild", "main", { parent: "child" });
	enqueue(env, { ...parent, session: "child", queued: "child", rules: "new-rules" });
	await sendPass({ ...pass.deps, sessions: async () => [child, grandchild, repriced(old)] });
	expect(pass.uploads.flatMap((u) => parseUpload(u.body).records.map((r) => [r.session, r.rulesVersion]))).toEqual([
		["child", "new-rules"],
		["grandchild", "new-rules"],
		["old", parent.rules],
	]);
	expect(remembered(env)).toEqual([]);
});

test("a review queue 401 also releases both record lanes", async () => {
	const { env, pass, addFresh } = await history();
	addFresh();
	await expect(
		sendPass({
			...pass.deps,
			sessions: async () => {
				throw new Error("timeout");
			},
		}),
	).rejects.toThrow("timeout");
	expect(nextRetry(env, pass.clock.now)).toBe(pass.clock.now + BACKOFF_START);
	queueMerge(env, 1001, {
		repository: "acme/proj",
		number: 1,
		head: "a".repeat(40),
		mode: "manual",
		at: "2026-11-06T12:00:00.000Z",
		rulesVersion: "dev",
	});
	await expect(
		flushReviews({ ...pass.deps, fetch: (async () => new Response("", { status: 401 })) as typeof fetch }),
	).rejects.toThrow("401");
	expect(nextRetry(env, pass.clock.now)).toBeNull();
	expect(remembered(env)).toEqual(["old"]);
	expect(pending(env)).toHaveLength(1);
});
