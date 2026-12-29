// The backfills `backfill.ts` runs, against a fake ingest server and query endpoint.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload, type RecordUpload, type SessionRecord } from "@kixel-ai/quest-core/record";
import { withPassLock } from "../../packages/cli/src/telemetry/flush";
import { flushRequest, type Pending } from "../../packages/cli/src/telemetry/queue";
import type { SendDependencies } from "../../packages/cli/src/telemetry/send";
import type { Session } from "../../packages/cli/src/telemetry/sessions";
import { tempDir } from "../../packages/cli/test/fixture";
import { parseBackfill } from "./backfill";
import { repriceIncomplete } from "./reprice";
import { resendLines, resendMissing } from "./resend";

const URL_ = "https://kixel.example";

/** A checkout with a GitHub origin. */
function checkout(): string {
	const dir = tempDir();
	execFileSync("git", ["init", "-q", dir]);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/proj.git"]);
	return dir;
}

function transcript(): string {
	const path = join(tempDir(), "s.jsonl");
	writeFileSync(path, `{"type":"summary"}\n{"type":"user","timestamp":"2026-11-06T10:00:00Z"}\n`);
	return path;
}

/** A user's state and config, sending to and querying one ingest server. */
function ingestHome(): NodeJS.ProcessEnv {
	return {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		XDG_CACHE_HOME: tempDir(),
		QUEST_INGEST_URL: URL_,
		QUEST_INGEST_TOKEN: "static",
		QUEST_QUERY_TOKEN: "q",
	};
}

/** The stops queued for the next flush, by session. */
function queued(env: NodeJS.ProcessEnv): Pending[] {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Pending)
		.sort((a, b) => a.session.localeCompare(b.session));
}

/** A token-max session in acme/proj on `branch`. */
const session = (id: string, branch: string, extra: Partial<Session> = {}): Session => ({
	host: null,
	harness: "claude",
	id,
	parent: null,
	review: false,
	cwd: "/w",
	repositories: ["acme/proj"],
	branches: [{ name: branch, first: Date.parse("2026-11-06T10:00:00Z"), last: Date.parse("2026-11-06T10:30:00Z") }],
	start: Date.parse("2026-11-06T10:00:00Z"),
	end: Date.parse("2026-11-06T11:00:00Z"),
	models: [{ model: "m", effort: "high", input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 2, complete: true }],
	cost: 2,
	complete: true,
	skippedLines: 0,
	deferredBytes: 0,
	files: [],
	...extra,
});

const OLD_CATALOG = "00000000000000aa";
const NEW_CATALOG = "00000000000000bb";

/** `s` priced by a token-max that lacks its model's rates, or by one that has them. */
const unpriced = (s: Session): Session => ({
	...s,
	models: [{ ...s.models[0]!, model: "new-model", cost: 0, complete: false, unpricedCodes: ["missing_catalog_rate"] }],
	catalogRevision: OLD_CATALOG,
	cost: 0,
	complete: false,
});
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

/** A record the store holds, as an older pass sent it for a detached reviewer. */
const storedRecord = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
	harness: "codex",
	session: id,
	parent: null,
	repository: "acme/proj",
	branch: "fix/x",
	quest: null,
	pulls: [5],
	role: "reviewing",
	models: [
		{
			model: "new-model",
			effort: "high",
			input: 1,
			cacheWrite: 0,
			cacheRead: 0,
			output: 1,
			cost: 0,
			complete: false,
			unpricedCodes: ["missing_catalog_rate"],
		},
	],
	catalogRevision: OLD_CATALOG,
	cost: 0,
	complete: false,
	start: "2026-11-06T10:00:00.000Z",
	end: "2026-11-06T11:00:00.000Z",
	waits: [],
	gated: [],
	shell: null,
	split: null,
	routing: {
		size: "M",
		picked: { harness: "codex", model: "gpt", effort: "high" },
		arm: null,
		cohort: null,
		passed: [],
	},
	rulesVersion: "0.30.0",
	...extra,
});

/**
 * An ingest host's dependencies whose query server stores `stored`, by repository ID, recording each SQL and upload, and
 * refusing uploads naming a repository in `stale` as the store refuses one it no longer admits under that name.
 */
function store(
	env: NodeJS.ProcessEnv,
	sessions: Session[],
	stored: { id: number; record: SessionRecord }[],
	stale: string[] = [],
) {
	const sql: string[] = [];
	const bodies: RecordUpload[] = [];
	const windows: Date[] = [];
	const github = async (input: string | URL | Request) => {
		const named = /^\/repos\/acme\/(proj|other)$/.exec(new URL(String(input)).pathname)?.[1];
		if (!named) return new Response("not found", { status: 404 });
		return Response.json({
			id: named === "proj" ? 1001 : 1002,
			owner: { login: "acme" },
			name: named,
			default_branch: "main",
			clone_url: `https://github.com/acme/${named}.git`,
			ssh_url: `git@github.com:acme/${named}.git`,
			fork: false,
			private: false,
		});
	};
	const fetch_ = async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url === `${URL_}/ingest/repositories`) return Response.json({ login: "me", repositories: ["acme/proj"] });
		if (url === `${URL_}/api/query?format=json`) {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer q");
			const text = String(init?.body);
			sql.push(text);
			const line = (row: object) => `${JSON.stringify(row)}\n`;
			const asked = [...text.matchAll(/\('(\w+)', '([\w-]+)'\)/g)].map((m) => `${m[1]}\0${m[2]}`);
			const rows = asked.length
				? stored
						.filter(({ record }) => asked.includes(`${record.harness}\0${record.session}`))
						.map(({ id, record }) =>
							line({
								harness: record.harness,
								session: record.session,
								repository_id: String(id),
								raw: JSON.stringify(record),
							}),
						)
				: stored.map(({ record }) =>
						line({
							harness: record.harness,
							session: record.session,
							start_ms: String(Date.parse(record.start)),
						}),
					);
			return new Response(rows.join(""));
		}
		if (url === `${URL_}/ingest/prices`)
			return new Response("{}", { headers: { etag: `"${createHash("sha256").update("{}").digest("hex")}"` } });
		expect(url).toBe(`${URL_}/ingest/records`);
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer static");
		const body = parseUpload(JSON.parse(String(init?.body)));
		if (stale.includes(body.records[0]!.repository))
			return new Response("repository acme/old (id 1001) is not one the Kixel Quest App admits here", {
				status: 422,
			});
		bodies.push(body);
		return Response.json({ rows: {} });
	};
	const deps: SendDependencies = {
		env,
		github: () => ({
			fetch: github as typeof fetch,
			now: Date.now,
			sleep: async () => {},
			token: "t",
			quota: "wait",
			warn: () => {},
		}),
		sessions: async (_prices, since) => {
			windows.push(since);
			return sessions;
		},
		pricingKey: async () => "0.1.0",
		waits: () => [],
		now: () => Date.parse("2026-11-06T12:00:00Z"),
		interval: 60_000,
		fetch: fetch_ as typeof fetch,
	};
	return { deps, sql, bodies, windows };
}

test("reprice sends again only stored incomplete records with transcripts here, keeping all else as stored", async () => {
	const env = ingestHome();
	const codex = (id: string, extra: Partial<Session> = {}) =>
		session(id, "fix/x", { harness: "codex", files: [transcript()], ...extra });
	const kept = session("kept", "quest/m0/a", { files: [transcript()] });

	const sessions = [
		repriced(codex("old")),
		unpriced(codex("unknown")),
		codex("exact"),
		repriced(kept),
		repriced(codex("moved")),
		repriced(codex("orphan")),
	];
	const stored = [
		{ id: 1001, record: storedRecord("old") },
		// token-max still cannot price it, so it is not resent.
		{ id: 1001, record: storedRecord("unknown") },
		// Another host's: token-max lists no transcript for it here.
		{ id: 1001, record: storedRecord("elsewhere") },
		{ id: 1001, record: storedRecord("kept", { harness: "claude", role: "implementing", pulls: [7] }) },
		// Sent before its repository was renamed, so the store no longer admits it under that name.
		{ id: 1001, record: storedRecord("moved", { repository: "acme/old" }) },
		// Neither its sender nor the store's name history names its repository.
		{ id: 0, record: storedRecord("orphan", { repository: "acme/gone" }) },
	];
	const pass = store(env, sessions, stored, ["acme/old"]);
	const done = await repriceIncomplete(pass.deps, Date.parse("2026-11-01T00:00:00Z"));
	expect(done).toEqual({
		stored: 6,
		local: 5,
		sent: 2,
		exact: 2,
		unread: [
			"codex session orphan: the store resolves acme/gone to no repository",
			`${URL_}/ingest/records refused 1 records of acme/old: repository acme/old (id 1001) is not one the Kixel Quest App admits here`,
		],
	});
	expect(pass.sql[0]).toContain("NOT (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))");
	expect(pass.sql[0]).toContain(`start >= fromUnixTimestamp64Milli(toInt64(${Date.parse("2026-11-01T00:00:00Z")}))`);
	expect(pass.sql[0]).toContain("FROM sessions FINAL");
	expect(pass.sql[1]).toContain("aliases[repository]");
	expect(pass.sql[1]).toContain(
		"FROM sessions FINAL WHERE (harness, session) IN (('codex', 'old'), ('codex', 'unknown'), ('claude', 'kept'), ('codex', 'moved'), ('codex', 'orphan')) AND NOT (complete",
	);
	expect(pass.windows).toEqual([new Date("2026-11-06T10:00:00Z")]);
	// Only its pricing changes: each session's role, PR, routing, and rules
	// stay as stored.
	// The reprice drops the stale codes and names the catalog that priced it now.
	const patched = (record: SessionRecord, s: Session) => ({
		...record,
		catalogRevision: NEW_CATALOG,
		models: [s.models[0]!],
		cost: 3,
		complete: true,
	});
	expect(pass.bodies).toEqual([
		{
			repositoryId: 1001,
			records: [
				patched(storedRecord("old"), repriced(codex("old"))),
				patched(storedRecord("kept", { harness: "claude", role: "implementing", pulls: [7] }), repriced(kept)),
			],
			breakages: [],
		},
	]);
	expect(queued(env)).toEqual([]);
});

test("resend queues what the store never received, each once and in the role it played", async () => {
	const env = ingestHome();
	const root = checkout();
	const file = (...lines: object[]) => {
		const path = transcript();
		for (const line of lines) appendFileSync(path, `${JSON.stringify(line)}\n`);
		return path;
	};
	const headless = (harness: string, prompt: string) =>
		harness === "claude"
			? file({ type: "user", entrypoint: "sdk-cli", message: { content: prompt } })
			: file({ type: "session_meta", payload: { originator: "codex_exec" } }, { payload: { text: prompt } });
	const PROMPT = "Read the change from these files, written with `git diff`";
	const quote = file({ type: "user", entrypoint: "t3-code", message: { content: PROMPT } });
	const at = { cwd: root, repositories: ["acme/proj"] };
	const codex = { ...at, harness: "codex" };
	const listed = [
		session("stored", "quest/m0/a", { ...at, files: [quote] }),
		session("late", "quest/m0/a", { ...at, parent: "stored", files: [quote] }),
		// A writer that quotes a review prompt is still a writer.
		session("writer", "quest/m0/a", { ...at, files: [quote] }),
		session("agent", "quest/m0/a", { ...at, parent: "writer", files: [quote] }),
		session("reviewer", "quest/m0/a", { ...codex, files: [headless("codex", PROMPT)] }),
		session("tiebreaker", "quest/m0/a", { ...at, files: [headless("claude", PROMPT)] }),
		session("script", "quest/m0/a", { ...codex, files: [headless("codex", "Reply ok.")] }),
		session("gone", "quest/m0/a", { ...at, files: [join(tempDir(), "gone.jsonl")] }),
		// Its deleted checkout left nothing naming a repository, so the count must not read as complete.
		session("lost", "main", { ...at, cwd: "/deleted", repositories: null, files: [quote] }),
		session("elsewhere", "main", { ...at, cwd: "/other", repositories: ["acme/other"], files: [quote] }),
	];
	const stored = [{ id: 1001, record: storedRecord("stored", { harness: "claude" }) }];
	const pass = store(env, listed, stored);
	const worker = pass.deps.fetch;
	const line = (row: object) => `${JSON.stringify(row)}\n`;
	pass.deps.fetch = (async (input, init) =>
		String(input).endsWith("/api/query?format=json") && String(init?.body).includes("review_rounds")
			? new Response(line({ harness: "codex", session: "reviewer", repository: "acme/proj", number: "7" }))
			: worker(input, init)) as typeof fetch;
	const missing = { repositories: ["acme/proj"], since: Date.parse("2026-11-06T00:00:00Z") };

	const planned = await resendMissing(pass.deps, missing, { dryRun: true });
	expect(resendLines(planned, true)).toEqual([
		"would send 3 missing sessions of acme/proj (1 reviewing, 1 advising, 1 other) with 1 sub-agents, $8.00 at list price",
		"left 1 missing sessions that name no writer, review round, or branch",
		"left 1 missing sessions whose transcript is gone",
		"left 1 missing sessions of any repository, since nothing left on this host names theirs",
		"left 1 missing sessions of the repositories spawned by a session not sent",
	]);
	expect(queued(env)).toEqual([]);
	expect(pass.bodies).toEqual([]);

	await resendMissing(pass.deps, missing);
	const reviewed = { branch: "quest/m0/a", pull: null };
	expect(queued(env).map((p) => [p.session, p.origin, p.url, p.reviewed])).toEqual([
		[
			"reviewer",
			"acme/proj",
			`${URL_}/ingest`,
			{ ...reviewed, pull: "https://github.com/acme/proj/pull/7", role: "reviewing" },
		],
		["tiebreaker", "acme/proj", `${URL_}/ingest`, { ...reviewed, role: "advising" }],
		["writer", "acme/proj", `${URL_}/ingest`, undefined],
	]);
	expect(existsSync(flushRequest(env))).toBe(true);
	expect(pass.bodies).toEqual([]);

	// A second run finds them queued.
	expect((await resendMissing(pass.deps, missing)).repositories.size).toBe(0);
	expect(queued(env)).toHaveLength(3);
});

test("resend refuses a repository the server does not serve before reading any transcript", async () => {
	const pass = store(ingestHome(), [], []);
	await expect(resendMissing(pass.deps, { repositories: ["acme/typo"], since: 0 })).rejects.toThrow(
		"does not serve acme/typo",
	);
	expect(pass.windows).toEqual([]);
});

test("reprice fails before reading anything without an ingest server, or querying another", async () => {
	const env: NodeJS.ProcessEnv = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir() };
	const { deps, sql } = store(env, [], []);
	await expect(repriceIncomplete(deps, null)).rejects.toThrow("none is configured");
	Object.assign(env, { QUEST_INGEST_URL: URL_, QUEST_INGEST_TOKEN: "static" });
	mkdirSync(join(env.XDG_CONFIG_HOME!, "quest"));
	writeFileSync(
		join(env.XDG_CONFIG_HOME!, "quest", "query.json"),
		JSON.stringify({ url: "https://other.example", token: "q" }),
		{ mode: 0o600 },
	);
	await expect(repriceIncomplete(deps, null)).rejects.toThrow(
		"the query server https://other.example is not the ingest server",
	);
	expect(sql).toEqual([]);
});

test("a backfill waits for a killed pass's lock and releases its own even on failure", async () => {
	const env = ingestHome();
	const locks = new Set([join(flushRequest(env), "..", "lock")]);
	const events: string[] = [];
	const deps = {
		env,
		lock: async (path: string) => {
			if (locks.has(path)) return null;
			locks.add(path);
			return async () => void locks.delete(path);
		},
		sleep: async () => {
			events.push("holder died");
			locks.clear();
		},
	};
	const work = async () => {
		events.push(`locked: ${locks.size}`);
		throw new Error("the query server is down");
	};
	await expect(withPassLock(deps, () => {}, work)).rejects.toThrow("the query server is down");
	expect(events).toEqual(["holder died", "locked: 1"]);
	expect(locks.size).toBe(0);
});

test("arguments name one backfill whole, refusing what it does not take", () => {
	const since = new Date("2026-11-06T00:00:00").getTime();
	expect(parseBackfill(["reprice"])).toEqual({ mode: "reprice", since: null });
	expect(parseBackfill(["resend", "Acme/Proj", "--since", "2026-11-06", "--dry-run"])).toEqual({
		mode: "resend",
		repositories: ["acme/proj"],
		since,
		dryRun: true,
	});
	for (const [args, message] of [
		[[], "reprice or resend"],
		[["reprice", "--dry-run"], "takes only --since"],
		[["reprice", "--since", "2026-02-30"], "YYYY-MM-DD"],
		[["resend", "acme/proj"], "--since"],
		[["resend", "proj", "--since", "2026-11-06"], "not an owner/repo"],
	] as const)
		expect(() => parseBackfill([...args])).toThrow(message);
});
