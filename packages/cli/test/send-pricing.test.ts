// Sessions sent again once token-max can price them.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload } from "@kixel-ai/quest-core/record";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";
import { ROUTING_AGE } from "../src/review/routing";
import { Interrupted } from "../src/sys/interrupt";
import { type Pending, queue, refuse } from "../src/telemetry/queue";
import { BACKOFF_START, HEARTBEAT_INTERVAL, heartbeat, type SendDependencies, sendPass } from "../src/telemetry/send";
import type { Session } from "../src/telemetry/sessions";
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
