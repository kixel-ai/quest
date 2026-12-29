import { expect, test } from "bun:test";
import { buildRecords } from "@kixel-ai/quest-cli/telemetry/records";
import type { Session } from "@kixel-ai/quest-cli/telemetry/sessions";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { attributeSessions } from "@kixel-ai/quest-server/test/clickhouse";
import { admit, pull, repositoryId } from "@kixel-ai/quest-server/test/seed";
import { ingestServer, iso, NOW, QUEST_ID, record } from "./server";

const server = ingestServer();
const { post, postTwice, select } = server;

test("records land as sessions and breakages under the token's host, and a retry replaces them", async () => {
	const incident = {
		repository: "kixel-ai/quest",
		culprit: null,
		fix: null,
		incident: "https://alerts.example/1",
		found: "canary",
		at: iso(NOW - 120_000),
	};
	expect(
		await postTwice(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ resumeLineage: "lineage" })],
			breakages: [incident],
		}),
	).toEqual({
		rows: { sessions: 1, breakage_reports: 1 },
	});
	const [session] = await select("SELECT * EXCEPT (ingested_at, raw), raw FROM sessions FINAL");
	expect(await select("SELECT count() AS n FROM sessions FINAL")).toEqual([{ n: 1 }]);
	expect(session).toMatchObject({
		harness: "claude",
		session: "s1",
		repository: "kixel-ai/quest",
		repository_id: QUEST_ID,
		resume_lineage: "lineage",
		pulls: [7],
		size: "L",
		model: "claude-opus-5-5",
		effort: "high",
		arm: "A",
		cohort: "m-writer-effort",
		rules_version: "v0.37.0",
		breaker_verdict: null,
		input_tokens: 11,
		cache_write_tokens: 22,
		cache_read_tokens: 33,
		output_tokens: 44,
		cost: 1.5,
		complete: false,
		host: "laptop",
		start: "2030-03-04 11:30:00.000",
		waits: [{ kind: "pull", start: "2030-03-04 12:20:00.000", end: "2030-03-04 12:25:00.000", until: "checks:passed" }],
	});
	expect(JSON.parse(session!.raw as string)).toEqual(record({ resumeLineage: "lineage" }));
	expect(await select("SELECT repository, culprit, fix_repository, fix, incident, found FROM v_breakages")).toEqual([
		{
			repository: "kixel-ai/quest",
			culprit: 0,
			fix_repository: "",
			fix: 0,
			incident: "https://alerts.example/1",
			found: "canary",
		},
	]);
	const culprit = { merged: null, tier: null, size: null, writers: [], reviewers: [] };
	// Only a signed merge attributes a fix: a post naming one, or a fix it replaced, lands nothing at all.
	for (const claim of [
		{ ...incident, culprit: { ...culprit, number: 1 }, fix: 3 },
		{ ...incident, incident: "https://alerts.example/2", culprit: { ...culprit, number: 1 }, replaces: 2 },
	]) {
		const refused = await post(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ session: "claim" })],
			breakages: [claim],
		});
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("cannot name a fix");
	}
	expect(await select("SELECT count() AS n FROM breakage_reports FINAL")).toEqual([{ n: 1 }]);
	expect(await select("SELECT count() AS n FROM sessions WHERE session = 'claim'")).toEqual([{ n: 0 }]);
	// An unrouted interactive session leaves its routing columns null.
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "s2", role: "interactive", routing: null })],
		breakages: [],
	});
	expect(await select("SELECT role, size, model, arm FROM v_priced_sessions WHERE session = 's2'")).toEqual([
		{ role: "interactive", size: null, model: null, arm: null },
	]);
});

test("a breaking session lands with its outcome, read back through v_priced_sessions", async () => {
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [
			record({ session: "b1", role: "breaking", breakerVerdict: "reproduced" }),
			record({ session: "b2", role: "breaking", breakerVerdict: "clean" }),
			record({ session: "b3", role: "breaking" }),
		],
		breakages: [],
	});
	expect(
		await select(
			"SELECT session, role, breaker_verdict FROM v_priced_sessions WHERE session LIKE 'b_' ORDER BY session",
		),
	).toEqual([
		{ session: "b1", role: "breaking", breaker_verdict: "reproduced" },
		{ session: "b2", role: "breaking", breaker_verdict: "clean" },
		{ session: "b3", role: "breaking", breaker_verdict: null },
	]);
	const refused = await post(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "b4", breakerVerdict: "clean" })],
		breakages: [],
	});
	expect(refused.status).toBe(400);
	expect(await refused.text()).toContain("breakerVerdict is set on role implementing");
});

test("a record's passed-over entries and per-model pricing gaps land in columns of their own", async () => {
	const { models, routing } = record();
	const gaps = ["missing_catalog_rate", "unsupported_speed"];
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [
			record({
				harness: "codex",
				session: "typed",
				models: [models[0], { ...models[0], model: null, unpricedCodes: gaps }],
				routing: { ...routing, passed: [{ harness: "codex", model: "gpt", effort: "high", reason: "limited" }] },
			}),
			record({ harness: "codex", session: "plain" }),
		],
		breakages: [],
	});
	expect(
		await select(
			"SELECT session, fell_through, model_unpriced_codes FROM v_sessions WHERE session IN ('typed', 'plain') ORDER BY session",
		),
	).toEqual([
		{ session: "plain", fell_through: false, model_unpriced_codes: [] },
		{ session: "typed", fell_through: true, model_unpriced_codes: [{ model: null, codes: gaps }] },
	]);
	const refused = await post(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "pa2", routing: { ...routing, planAdvice: "yes" } })],
		breakages: [],
	});
	expect(refused.status).toBe(400);
	expect(await refused.text()).toContain("routing.planAdvice is not a boolean");
});

test("records refuse retired session fields and wait kinds", async () => {
	const { start, end } = record();
	for (const fields of [
		{ turns: [{ start, end }] },
		{ emptyPolls: { turns: 1, tokens: 12 } },
		{ waits: [{ kind: "person", start, end, until: null }] },
	]) {
		const response = await post(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ session: "retired", ...fields })],
			breakages: [],
		});
		expect(response.status).toBe(400);
	}
	expect(await select("SELECT session FROM sessions WHERE session = 'retired'")).toEqual([]);
});

test("per-PR query shares overlapping waits and CPU and counts time outside waits as unknown", async () => {
	const at = (ms: number) => iso(NOW + ms);
	const interval = (start: number, end: number) => ({ start: at(start), end: at(end) });
	const newer = record({
		session: "benchmark",
		repository: "acme/benchmark",
		pulls: [41, 42],
		...interval(0, 10_000),
		waits: [
			{ kind: "gate-run", ...interval(2000, 4000), until: null },
			{ kind: "pull", ...interval(3500, 6000), until: "checks:passed" },
			{ kind: "merge-queue", ...interval(9500, 10_500), until: null },
		],
		gated: [{ command: "just check", ...interval(1900, 4000), admitted: at(2000), cpu: 3000.5 }],
		shell: [
			{ calls: [{ command: "git status", ...interval(6500, 6501) }], cpu: 13, shared: true },
			{ calls: [{ command: "rg", ...interval(6600, 6603) }], cpu: 2, shared: false },
		],
	});
	const historical = record({
		session: "benchmark-old",
		repository: "acme/benchmark",
		pulls: [42],
		// Its own start, since Claude sessions sharing one read as snapshots of a single resumed session.
		...interval(1, 101),
		waits: null,
	});
	await admit(server.db, "acme/benchmark");
	const upload = { repositoryId: repositoryId("acme/benchmark"), records: [newer, historical], breakages: [] };
	expect(await postTwice(INGEST.records.path, upload)).toEqual({
		rows: { sessions: 2, breakage_reports: 0 },
	});
	// The waits cover 5 s of the 10.5 s span. Each PR gets half the remaining 5.5 s, and PR 42 has 100 ms more.
	const result = await select(`SELECT number, input_tokens, wait_ms, unknown_ms, observed_cpu_ms,
		sessions_without_waits, waits_by_kind_ms
		FROM v_pr_benchmark WHERE repository = 'acme/benchmark' ORDER BY number`);
	expect(result).toEqual([
		{
			number: 41,
			input_tokens: 5.5,
			wait_ms: 2500,
			unknown_ms: 2750,
			observed_cpu_ms: 1501.25,
			sessions_without_waits: 0,
			waits_by_kind_ms: { "gate-run": 1000, pull: 1250, "merge-queue": 500 },
		},
		{
			number: 42,
			input_tokens: 16.5,
			wait_ms: 2500,
			unknown_ms: 2850,
			observed_cpu_ms: 1501.25,
			sessions_without_waits: 1,
			waits_by_kind_ms: { "gate-run": 1000, pull: 1250, "merge-queue": 500 },
		},
	]);
});

test("session ingest merges legacy, concurrent and mixed assignments without changing scalar arms", async () => {
	const legacy = { "m-writer-effort": "A" };
	const concurrent = { "review-shift": "nominal", breaker: "control" };
	const routing = record().routing;
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		breakages: [],
		records: [
			record({ session: "exp1", pulls: [81] }),
			record({
				session: "exp2",
				pulls: [82],
				routing: { ...routing, arm: null, cohort: null, experiments: concurrent },
			}),
			record({ session: "exp3", pulls: [83], routing: { ...routing, experiments: concurrent } }),
		],
	});
	for (const source of ["sessions FINAL", "v_sessions", "v_priced_sessions", "ui_writer_pulls"]) {
		const writer = source === "ui_writer_pulls";
		expect(
			await select(
				`SELECT arm,cohort,experiments FROM ${source} WHERE ${writer ? "number IN (81,82,83) ORDER BY number" : "session IN ('exp1','exp2','exp3') ORDER BY session"}`,
			),
		).toEqual([
			{ arm: "A", cohort: routing.cohort, experiments: legacy },
			{ arm: null, cohort: null, experiments: concurrent },
			{ arm: "A", cohort: routing.cohort, experiments: { ...legacy, ...concurrent } },
		]);
	}
});

test("parallel agy advisors starting in the same second retain each PR's spend", async () => {
	const advisor = (session: string, pull: number, cost: number, minutes: number) =>
		record({
			harness: "agy",
			session,
			role: "advising",
			pulls: [pull],
			branch: `fix/${pull}`,
			quest: null,
			routing: null,
			waits: [],
			models: [{ ...record().models[0], model: "gemini-4-neon", cost }],
			cost,
			complete: true,
			end: iso(NOW - minutes * 60_000),
		});
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		breakages: [],
		records: [advisor("parallel-a", 91, 2, 10), advisor("parallel-b", 92, 5, 5)],
	});
	expect(await select("SELECT number, cost FROM v_pr_cost WHERE number IN (91, 92) ORDER BY number")).toEqual([
		{ number: 91, cost: 2 },
		{ number: 92, cost: 5 },
	]);
});

test("Claude resumes that rewrite a transcript collapse, while forks with their own start add", async () => {
	const hour = 60 * 60_000;
	const row = (session: string, pull: number, cost: number, started: number, ended: number) =>
		record({
			harness: "claude",
			session,
			pulls: [pull],
			start: iso(NOW - started * hour),
			end: iso(NOW - ended * hour),
			cost,
			models: [{ ...record().models[0], cost }],
		});
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		breakages: [],
		records: [
			// The role a session records does not follow it to its new ID.
			{ ...row("rewrite-a", 94, 2, 8, 7), role: "coordinating" as const },
			{ ...row("rewrite-b", 94, 5, 8, 6), role: "interactive" as const },
			row("source", 95, 2, 9, 5),
			row("fork", 95, 3, 5, 4),
		],
	});
	expect(await select("SELECT number, cost FROM v_pr_cost WHERE number IN (94, 95) ORDER BY number")).toEqual([
		{ number: 94, cost: 5 },
		{ number: 95, cost: 5 },
	]);
	expect(await select("SELECT session, role FROM v_sessions WHERE session LIKE 'rewrite-%'")).toEqual([
		{ session: "rewrite-b", role: "coordinating" },
	]);
});

test("a session's reached branches and whether its role was set are stored, or read as one it spent whole on its branch", async () => {
	const sent = [
		{ name: "fix", first: iso(NOW - 120_000), last: iso(NOW - 60_000), headRepository: "me/quest", pull: null },
		{ name: "quest/m0/a", first: iso(NOW - 60_000), last: iso(NOW), headRepository: "kixel-ai/quest", pull: 9 },
	];
	const upload = (fields: Parameters<typeof record>[0]) => ({
		repositoryId: QUEST_ID,
		records: [record(fields)],
		breakages: [],
	});
	await postTwice(INGEST.records.path, upload({ session: "reached", reachedBranches: sent, roleExplicit: false }));
	await postTwice(INGEST.records.path, upload({ session: "reached-none", reachedBranches: [], roleExplicit: true }));
	await postTwice(INGEST.records.path, upload({ session: "reached-older", branch: "fix" }));
	const stored = await select(
		`SELECT session, role_explicit, arrayMap(b -> (b.name, b.head_repository, b.pull), reached_branches) AS branches,
			arrayMap(b -> dateDiff('second', b.first, b.last), reached_branches) AS seconds
			FROM sessions FINAL WHERE startsWith(session, 'reached') ORDER BY session`,
	);
	expect(stored).toEqual([
		{
			session: "reached",
			role_explicit: false,
			branches: [
				["fix", "me/quest", null],
				["quest/m0/a", "kixel-ai/quest", 9],
			],
			seconds: [60, 60],
		},
		{ session: "reached-none", role_explicit: true, branches: [], seconds: [] },
		{
			session: "reached-older",
			role_explicit: true,
			branches: [["fix", "kixel-ai/quest", null]],
			seconds: [3540],
		},
	]);
	const backwards = { ...sent[0]!, last: iso(NOW - 180_000) };
	expect((await post(INGEST.records.path, upload({ reachedBranches: [backwards] }))).status).toBe(400);
});

test("a session quest sent before its PR opened reads that PR from v_sessions, with no resend", async () => {
	const hour = 3_600_000;
	const sent = (id: string, extra: Partial<Session> = {}): Session => ({
		host: null,
		harness: "claude",
		id,
		parent: null,
		review: false,
		cwd: null,
		repositories: ["kixel-ai/quest"],
		branches: [],
		start: NOW - 2 * hour,
		end: NOW - hour,
		models: [],
		cost: 0,
		complete: true,
		skippedLines: 0,
		deferredBytes: 0,
		files: [],
		...extra,
	});
	const sessions = [
		sent("late-writer", { branches: [{ name: "quest/m0/late", first: NOW - 2 * hour, last: NOW - hour }] }),
		sent("late-helper", { parent: "late-writer" }),
	];
	const records = buildRecords({
		repository: "kixel-ai/quest",
		sessions,
		emit: new Set(sessions),
		known: (s) => s.repositories,
		waits: [],
		since: 0,
	});
	await postTwice(INGEST.records.path, { repositoryId: QUEST_ID, records: [...records.values()], breakages: [] });
	const read = async () => {
		await attributeSessions(server.db);
		return select("SELECT session, pulls, role FROM v_sessions WHERE startsWith(session, 'late-') ORDER BY session");
	};
	expect(await read()).toEqual([
		{ session: "late-helper", pulls: [], role: "implementing" },
		{ session: "late-writer", pulls: [], role: "implementing" },
	]);
	await insert(server.db, "pulls", [
		pull({
			repository: "kixel-ai/quest",
			number: 96,
			head_ref: "quest/m0/late",
			head_repository: "kixel-ai/quest",
			head_repository_id: QUEST_ID,
			opened_at: iso(NOW),
		}),
	]);
	expect(await read()).toEqual([
		{ session: "late-helper", pulls: [96], role: "implementing" },
		{ session: "late-writer", pulls: [96], role: "implementing" },
	]);
});
