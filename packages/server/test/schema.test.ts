import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { ClickHouseError, type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { DATABASE, READONLY_USER, migrate, migrations, statements } from "../src/migrate";
import { startClickHouse, type TestServer } from "./clickhouse";
import { DAY, admit, breakage, iso, pull, repositoryId, reviewRun, round, session, sha, snapshot } from "./seed";

const PASSWORD = "reader-secret";

let server: TestServer;
let db: Connection;
let reader: Connection;

beforeAll(async () => {
	server = await startClickHouse();
	db = { ...server.admin, database: DATABASE };
	reader = { url: server.admin.url, user: READONLY_USER, password: PASSWORD, database: DATABASE };
	const list = migrations();
	const hostMetrics = list.findIndex((migration) => migration.name === "host_metrics");
	const base = list.slice(0, hostMetrics);
	expect(await migrate(server.admin, PASSWORD, base)).toEqual({ applied: base.map((m) => m.version) });
	const start = iso(Date.now() - DAY);
	const end = iso(Date.parse(start) + 1000);
	await insert(db, "sessions", [
		session({
			session: "legacy-host-metrics",
			raw: JSON.stringify({ shell: [{ calls: [{ command: "git log", start, end }], cpu: 150, shared: true }] }),
		}),
	]);
	expect(await migrate(server.admin, PASSWORD)).toEqual({
		applied: list.slice(hostMetrics).map((m) => m.version),
	});
});

afterAll(() => server?.stop());

/** Rows of `sql` as the read-only user, as `/api/query` would run it. */
const read = <T = Record<string, unknown>>(sql: string) => rows<T>(reader, sql);

test("a second run applies nothing and keeps the read-only password", async () => {
	expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
	expect(await read("SELECT 1 AS one")).toEqual([{ one: 1 }]);
});

test("a run refuses an applied migration that changed, or one the server lacks", async () => {
	const changed = migrations().map((m, i) => (i === 0 ? { ...m, checksum: "0".repeat(64) } : m));
	await expect(migrate(server.admin, PASSWORD, changed)).rejects.toThrow(/changed after it was applied/);
	await expect(migrate(server.admin, PASSWORD, migrations().slice(0, -1))).rejects.toThrow(/which this server lacks/);
});

test("the host metrics migration materializes legacy shell groups and can run twice", async () => {
	const sql = migrations().find((migration) => migration.name === "host_metrics")!.sql;
	for (const statement of statements(sql)) await exec(db, statement);
	expect(
		await read(`SELECT group_id, cpu_ms, shared, calls[1].command AS command, calls[1].exit AS exit
			FROM v_shell_groups WHERE session = 'legacy-host-metrics'`),
	).toEqual([{ group_id: null, cpu_ms: 150, shared: true, command: "git log", exit: null }]);
});

test("migration files are numbered from 1 without gaps and split into statements", () => {
	const dir = mkdtempSync(join(tmpdir(), "quest-migrations-"));
	writeFileSync(join(dir, "0001_a.sql"), "SELECT 1;\n");
	writeFileSync(join(dir, "0003_c.sql"), "SELECT 3;\n");
	expect(() => migrations(dir)).toThrow(/migration 2 is missing/);
	writeFileSync(join(dir, "2_bad.sql"), "");
	expect(() => migrations(dir)).toThrow(/NNNN_name.sql/);
	expect(statements("-- head\nSELECT ';' AS a,\n\t1;\n\n-- only a comment\nSELECT 2;\n")).toEqual([
		"-- head\nSELECT ';' AS a,\n\t1",
		"-- only a comment\nSELECT 2",
	]);
	expect(() => statements("SELECT 1;\nSELECT 2")).toThrow(/lacks its `;`/);
	// Every shipped migration splits cleanly, each statement idempotent so a failed run can run again; a guard only reads.
	for (const file of readdirSync(join(import.meta.dir, "..", "migrations"))) {
		const sql = readFileSync(join(import.meta.dir, "..", "migrations", file), "utf8");
		for (const statement of statements(sql))
			expect(statement).toMatch(
				/\b(IF NOT EXISTS|IF EXISTS|OR REPLACE|GRANT|ALTER USER|MATERIALIZE COLUMN|throwIf)\b/,
			);
	}
});

test("the read-only user can neither write, change its limits, nor reach outside the schema", async () => {
	const refused = async (sql: string, params: Record<string, string> = {}) => {
		const error = await exec(reader, sql, params).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ClickHouseError);
		return (error as ClickHouseError).body;
	};
	expect(await refused("INSERT INTO sessions (harness, session) VALUES ('x', 'y')")).toMatch(
		/READONLY|ACCESS_DENIED/,
	);
	expect(await refused("CREATE TABLE t (a UInt8) ENGINE = Memory")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("DROP TABLE sessions")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("ALTER TABLE sessions DELETE WHERE 1")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("SELECT 1 SETTINGS max_execution_time = 100")).toMatch(/READONLY/);
	expect(await refused("SELECT 1", { max_result_rows: "0" })).toMatch(/READONLY/);
	expect(await refused("SELECT * FROM url('http://127.0.0.1:1/', LineAsString)")).toMatch(/ACCESS_DENIED/);
	expect(await refused("SELECT * FROM file('x', LineAsString)")).toMatch(/ACCESS_DENIED/);
	// Other users' running statements and accounts stay out of reach.
	expect(await refused("SELECT query FROM system.processes")).toMatch(/ACCESS_DENIED/);
	expect(await refused("SELECT name FROM system.users")).toMatch(/ACCESS_DENIED/);
	expect(await refused("SELECT number FROM numbers(200000)")).toMatch(/TOO_MANY_ROWS_OR_BYTES/);
	const settings = await read<{ name: string; value: string }>(
		"SELECT name, value FROM system.settings WHERE name IN ('readonly', 'max_execution_time', 'max_memory_usage', 'final') ORDER BY name",
	);
	expect(settings).toEqual([
		{ name: "final", value: "1" },
		{ name: "max_execution_time", value: "10" },
		{ name: "max_memory_usage", value: "1000000000" },
		{ name: "readonly", value: "1" },
	]);
});

test("sessions read deduplicated, as views and as raw tables, the latest resend winning", async () => {
	const repository = "dedup/sessions";
	await insert(db, "sessions", [session({ repository, session: "a", cost: 1, pulls: [5] })]);
	await insert(db, "sessions", [session({ repository, session: "a", cost: 2, pulls: [5] })]);
	await insert(db, "sessions", [session({ repository, session: "b", cost: 3, pulls: [5, 6] })]);
	const where = `WHERE repository = '${repository}' ORDER BY session`;
	expect(await read(`SELECT session, cost FROM v_sessions ${where}`)).toEqual([
		{ session: "a", cost: 2 },
		{ session: "b", cost: 3 },
	]);
	expect(await read(`SELECT session, cost FROM sessions ${where}`)).toEqual([
		{ session: "a", cost: 2 },
		{ session: "b", cost: 3 },
	]);
	expect(
		await read(
			`SELECT session, number, cost FROM v_session_pulls WHERE repository = '${repository}' ORDER BY session, number`,
		),
	).toEqual([
		{ session: "a", number: 5, cost: 2 },
		{ session: "b", number: 5, cost: 1.5 },
		{ session: "b", number: 6, cost: 1.5 },
	]);
});

test("v_sessions totals each wait kind", async () => {
	const repository = "waits/sessions";
	const at = Date.now() - DAY;
	const wait = (kind: string, ms: number) => ({ kind, start: iso(at), end: iso(at + ms), until: null });
	await insert(db, "sessions", [
		session({
			repository,
			waits: [wait("gate-queue", 1000), wait("gate-queue", 500), wait("person", 7000), wait("pull", 3000)],
		}),
	]);
	expect(
		await read(
			`SELECT gate_queue_ms, gate_run_ms, pull_wait_ms, merge_queue_wait_ms, person_wait_ms, duration_ms FROM v_sessions WHERE repository = '${repository}'`,
		),
	).toEqual([
		{
			gate_queue_ms: 1500,
			gate_run_ms: 0,
			pull_wait_ms: 3000,
			merge_queue_wait_ms: 0,
			person_wait_ms: 7000,
			duration_ms: 60000,
		},
	]);
});

/** Insert snapshots, each as its tree row and its quests. */
async function snapshots(list: ReturnType<typeof snapshot>[]) {
	await insert(
		db,
		"quest_trees",
		list.map((s) => s.tree),
	);
	const quests = list.flatMap((s) => s.quests);
	if (quests.length > 0) await insert(db, "quest_snapshots", quests);
}

test("v_quests holds exactly each repository's latest snapshot, a retried batch and an emptied tree included", async () => {
	const now = Date.now();
	const latest = snapshot("state/a", 2, now - DAY, [
		{ path: "quest/m0/a.md", state: "claimed" },
		{ path: "quest/m0/b.md" },
	]);
	await snapshots([
		snapshot("state/a", 1, now - 2 * DAY, [{ path: "quest/m0/a.md" }, { path: "quest/m0/gone.md" }]),
		latest,
		snapshot("state/b", 3, now - 2 * DAY, [{ path: "quest/m0/c.md" }]),
		snapshot("state/b", 4, now - DAY, []),
	]);
	await insert(db, "pulls", [pull({ repository: "state/a", quest: "quest/m0/a.md" })]);
	// The ingest retried the latest batch.
	await snapshots([latest]);
	expect(
		await read(
			"SELECT repository, path, state, commit FROM v_quests WHERE startsWith(repository, 'state/') ORDER BY repository, path",
		),
	).toEqual([
		{ repository: "state/a", path: "quest/m0/a.md", state: "claimed", commit: sha(2) },
		{ repository: "state/a", path: "quest/m0/b.md", state: "ready", commit: sha(2) },
	]);
});

test("v_quests matches a reference model over shuffled, repeated snapshot inserts", async () => {
	// A small LCG, so a failure reproduces.
	let seed = 7;
	const random = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return seed % n;
	};
	const now = Date.now();
	const all: ReturnType<typeof snapshot>[] = [];
	const expected = new Map<string, string[]>();
	for (let r = 0; r < 4; r++) {
		const repository = `model/${r}`;
		let newest: string[] = [];
		for (let c = 0; c < 6; c++) {
			const paths = Array.from({ length: random(5) }, (_, i) => `quest/m${random(2)}/${c}-${i}.md`);
			all.push(
				snapshot(
					repository,
					r * 100 + c,
					now - (10 - c) * DAY,
					[...new Set(paths)].map((path) => ({ path })),
				),
			);
			newest = [...new Set(paths)].sort();
		}
		expected.set(repository, newest);
	}
	// Shuffled, with some batches sent twice, as redelivered pushes would.
	const order = [...all, ...all.filter(() => random(3) === 0)];
	for (let i = order.length - 1; i > 0; i--) {
		const j = random(i + 1);
		[order[i], order[j]] = [order[j]!, order[i]!];
	}
	for (const batch of order) await snapshots([batch]);
	const got = await read<{ repository: string; path: string }>(
		"SELECT repository, path FROM v_quests WHERE startsWith(repository, 'model/') ORDER BY repository, path",
	);
	for (const [repository, paths] of expected)
		expect(got.filter((row) => row.repository === repository).map((row) => row.path)).toEqual(paths);
	expect(got.length).toBe([...expected.values()].flat().length);
});

test("v_milestones counts current quests by state and size and its 7-day burn; v_burndown counts each day", async () => {
	const now = Date.now();
	const repository = "burn/a";
	await snapshots([
		snapshot(repository, 1, now - 9 * DAY, [
			{ path: "quest/m0/1.md" },
			{ path: "quest/m0/2.md" },
			{ path: "quest/m0/3.md" },
			{ path: "quest/m0/4.md" },
			{ path: "quest/m0/epic/README.md", kind: "epic" },
			// Emptied within the 7 days: still listed, at 0 quests.
			{ path: "quest/m2/6.md", milestone: "m2" },
		]),
		snapshot(repository, 2, now - DAY, [
			{ path: "quest/m0/1.md", state: "claimed", size: "S" },
			{ path: "quest/m0/2.md", state: "waiting" },
			{ path: "quest/m1/5.md", milestone: "m1", size: "L" },
		]),
	]);
	await insert(db, "pulls", [pull({ repository, quest: "quest/m0/1.md" })]);
	expect(
		await read(
			`SELECT milestone, quests, ready, claimed, waiting, s, m, l, quests_7d_ago, burned_7d FROM v_milestones WHERE repository = '${repository}' ORDER BY milestone`,
		),
	).toEqual([
		{
			milestone: "m0",
			quests: 2,
			ready: 0,
			claimed: 1,
			waiting: 1,
			s: 1,
			m: 1,
			l: 0,
			quests_7d_ago: 4,
			burned_7d: 2,
		},
		{
			milestone: "m1",
			quests: 1,
			ready: 1,
			claimed: 0,
			waiting: 0,
			s: 0,
			m: 0,
			l: 1,
			quests_7d_ago: null,
			burned_7d: null,
		},
		{
			milestone: "m2",
			quests: 0,
			ready: 0,
			claimed: 0,
			waiting: 0,
			s: 0,
			m: 0,
			l: 0,
			quests_7d_ago: 1,
			burned_7d: 1,
		},
	]);
	expect(
		await read(
			`SELECT milestone, quests, delta FROM v_burndown WHERE repository = '${repository}' ORDER BY milestone, day`,
		),
	).toEqual([
		{ milestone: "m0", quests: 4, delta: 0 },
		{ milestone: "m0", quests: 2, delta: -2 },
		{ milestone: "m1", quests: 1, delta: 0 },
		{ milestone: "m2", quests: 1, delta: 0 },
		{ milestone: "m2", quests: 0, delta: -1 },
	]);
});

test("v_open_prs keeps each open PR's newest state and the review on its current head, an imported one's included", async () => {
	const repository = "prs/a";
	const now = Date.now();
	await admit(db, repository);
	await insert(db, "pulls", [
		pull({
			repository,
			number: 1,
			title: "new",
			head_sha: sha(11),
			updated_at: iso(now - DAY),
			waits: ["Maintainer: x"],
		}),
	]);
	// A redelivered older event arrives later and must not win.
	await insert(db, "pulls", [
		pull({ repository, number: 1, title: "old", head_sha: sha(10), updated_at: iso(now - 2 * DAY) }),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - DAY) }),
		pull({ repository, number: 3, draft: true, head_sha: sha(30) }),
	]);
	await insert(db, "review_runs", [
		reviewRun({ repository, number: 1, head: sha(10), outcome: "findings open" }),
		reviewRun({ repository, number: 1, head: sha(11), outcome: "passed", tier: "low" }),
		// An import from before reviews named their repository's ID resolves by the name it was posted under.
		reviewRun({ repository, repository_id: 0, number: 3, head: sha(30), outcome: "findings open", tier: "high" }),
	]);
	expect(
		await read(
			`SELECT number, title, draft, waiting, review_outcome, review_tier, url FROM v_open_prs WHERE repository = '${repository}' ORDER BY number`,
		),
	).toEqual([
		{
			number: 1,
			title: "new",
			draft: false,
			waiting: 1,
			review_outcome: "passed",
			review_tier: "low",
			url: "https://github.com/prs/a/pull/1",
		},
		{
			number: 3,
			title: "A PR",
			draft: true,
			waiting: 0,
			review_outcome: "findings open",
			review_tier: "high",
			url: "https://github.com/prs/a/pull/3",
		},
	]);
});

test("v_pr_cost splits spend by role and charges follow-up fixes to their culprits, across repositories", async () => {
	const a = "cost/a";
	const b = "cost/b";
	await admit(db, a, b);
	await insert(db, "sessions", [
		session({ repository: a, session: "w", role: "implementing", pulls: [1], cost: 2 }),
		session({ repository: a, session: "r", role: "reviewing", pulls: [1, 3], cost: 1 }),
		session({ repository: a, session: "i", role: "iterating", pulls: [1], cost: 0.25 }),
		session({ repository: a, session: "f", role: "implementing", pulls: [2], cost: 3 }),
		session({ repository: b, session: "x", role: "implementing", pulls: [7], cost: 4 }),
	]);
	await insert(db, "pulls", [pull({ repository: a, number: 1, title: "culprit", state: "merged" })]);
	await insert(db, "breakage_reports", [
		breakage({ repository: a, culprit: 1, fix_repository: a, fix: 2 }),
		// One fix in another repository naming two culprits: half its spend each.
		breakage({ repository: a, culprit: 1, fix_repository: b, fix: 7 }),
		breakage({ repository: a, culprit: 3, fix_repository: b, fix: 7 }),
		// The same fix closing a second incident of culprit 1 is still one fix of two culprits.
		breakage({ repository: a, culprit: 1, fix_repository: b, fix: 7, incident: "second" }),
	]);
	expect(
		await read(
			`SELECT number, title, sessions, cost, writing_cost, review_cost, iterate_cost, fixes, fix_cost, total_cost FROM v_pr_cost WHERE repository = '${a}' ORDER BY number`,
		),
	).toEqual([
		{
			number: 1,
			title: "culprit",
			sessions: 3,
			cost: 2.75,
			writing_cost: 2,
			review_cost: 0.5,
			iterate_cost: 0.25,
			fixes: 2,
			fix_cost: 5,
			total_cost: 7.75,
		},
		{
			number: 2,
			title: null,
			sessions: 1,
			cost: 3,
			writing_cost: 3,
			review_cost: 0,
			iterate_cost: 0,
			fixes: 0,
			fix_cost: 0,
			total_cost: 3,
		},
		{
			number: 3,
			title: null,
			sessions: 1,
			cost: 0.5,
			writing_cost: 0,
			review_cost: 0.5,
			iterate_cost: 0,
			fixes: 1,
			fix_cost: 2,
			total_cost: 2.5,
		},
	]);
});

test("v_escaped_bugs joins culprit writers, reviewers, finder, and a cross-repository fix; a fix closes its incident", async () => {
	const a = "bugs/a";
	const b = "bugs/b";
	await admit(db, a, b);
	const merged = Date.now() - 10 * DAY;
	await insert(db, "sessions", [
		session({
			repository: a,
			session: "w",
			role: "implementing",
			pulls: [1],
			model: "claude-opus-5-5",
			effort: "high",
		}),
		session({ repository: b, session: "f", role: "implementing", pulls: [9], cost: 1.5 }),
	]);
	await insert(db, "review_rounds", [
		round({ repository: a, number: 1, harness: "codex", session: "r1", model: "gpt", effort: "high" }),
		round({
			repository: a,
			number: 1,
			harness: "agy",
			session: "r2",
			model: "gemini",
			effort: "high",
			seat: "shadow",
		}),
	]);
	// An incident reported before its fix, then the fix naming it.
	await insert(db, "breakage_reports", [
		breakage({ repository: a, culprit: 0, fix_repository: a, fix: 0, incident: "deploy-1" }),
	]);
	await insert(db, "breakage_reports", [
		breakage({
			repository: a,
			culprit: 1,
			culprit_merged: iso(merged),
			culprit_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			fix_repository: b,
			fix: 9,
			incident: "deploy-1",
			found: "canary",
			at: iso(merged + 2 * DAY),
		}),
	]);
	expect(
		await read(
			`SELECT culprit, fix_repository, fix, incident, found, recorded_writers, session_writers, round_reviewers, days_to_find, fix_cost, cross_repository FROM v_escaped_bugs WHERE culprit_repository = '${a}'`,
		),
	).toEqual([
		{
			culprit: 1,
			fix_repository: b,
			fix: 9,
			incident: "deploy-1",
			found: "canary",
			recorded_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			session_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			round_reviewers: [{ harness: "codex", model: "gpt", effort: "high" }],
			days_to_find: 2,
			fix_cost: 1.5,
			cross_repository: true,
		},
	]);
	// An incident no fix has closed yet names no culprit, no fix, and no other repository.
	await insert(db, "breakage_reports", [
		breakage({ repository: b, culprit: 0, fix_repository: "", fix: 0, incident: "alert-2" }),
	]);
	expect(
		await read(
			`SELECT culprit, fix, incident, cross_repository FROM v_escaped_bugs WHERE culprit_repository = '${b}'`,
		),
	).toEqual([{ culprit: null, fix: null, incident: "alert-2", cross_repository: false }]);
});

test("v_model_cells reports a cell's spend, review rounds, first-round findings, and 7-day escaped-bug rate", async () => {
	const repository = "cells/a";
	const now = Date.now();
	const model = "cells-model";
	await admit(db, repository, "kixel-ai/quest");
	await insert(db, "sessions", [
		session({ repository, session: "1", pulls: [1], cost: 1, model, size: "S", effort: "low" }),
		session({ repository, session: "2", pulls: [2], cost: 3, model, size: "S", effort: "low" }),
		session({ repository, session: "3", pulls: [3], cost: 2, model, size: "S", effort: "low" }),
		// Not reviewed yet: neither a round nor a zero in the per-PR means.
		session({ repository, session: "4", pulls: [4, 5], cost: 2, model, size: "S", effort: "low" }),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		// Merged too recently to count toward the rate.
		pull({ repository, number: 3, state: "merged", merged_at: iso(now - DAY) }),
		// Closed recently, but only the first head actually landed eight days ago.
		...[4, 5].map((number) => pull({ repository, number, state: "closed", closed_at: iso(now - DAY) })),
	]);
	await insert(
		db,
		"queue_landings",
		[4, 5].map((number) => ({
			repository,
			repository_id: repositoryId(repository),
			number,
			base: "main",
			candidate: sha(number === 4 ? 1 : 9),
			at: iso(now - 8 * DAY),
		})),
	);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, session: "a", round: 1, findings: 2 }),
		round({ repository, number: 1, session: "a", round: 2, findings: 0 }),
		round({ repository, number: 1, session: "b", round: 1, findings: 5, seat: "shadow" }),
		round({ repository, number: 2, session: "c", round: 1, findings: 0 }),
	]);
	// Pull 3's low-risk run passed with no rounds, which counts as none.
	await insert(
		db,
		"review_runs",
		[1, 2, 3].map((number) => reviewRun({ repository, number, head: sha(number) })),
	);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, culprit_merged: iso(now - 20 * DAY), fix: 10, at: iso(now - 18 * DAY) }),
		// Found after its 7-day window: not an escape the rate counts.
		breakage({ repository, culprit: 2, culprit_merged: iso(now - 20 * DAY), fix: 11, at: iso(now - 5 * DAY) }),
		// Found before it merged, by a fix opened while it was still open: no escape either.
		breakage({ repository, culprit: 2, culprit_merged: iso(now - 20 * DAY), fix: 12, at: iso(now - 21 * DAY) }),
		breakage({ repository, culprit: 4, culprit_merged: null, fix: 13, at: iso(now - DAY) }),
	]);
	expect(
		await read(
			`SELECT size, role, effort, sessions, cost, cost_per_session, pulls, reviewed_pulls, rounds_per_pull, first_round_findings_per_pull, merged_7d, escaped_7d, escaped_rate_7d FROM v_model_cells WHERE model = '${model}'`,
		),
	).toEqual([
		{
			size: "S",
			role: "implementing",
			effort: "low",
			sessions: 4,
			cost: 8,
			cost_per_session: 2,
			pulls: 5,
			reviewed_pulls: 3,
			rounds_per_pull: 1,
			first_round_findings_per_pull: 2 / 3,
			merged_7d: 3,
			escaped_7d: 2,
			escaped_rate_7d: 2 / 3,
		},
	]);
});

test("v_host_health derives utilization, gate waits, cache savings, and the lowest quota headroom", async () => {
	const host = "health-host";
	const hour = "2026-11-30 10:00:00";
	await insert(db, "host_metrics", [
		{
			host,
			hour,
			cores: 4,
			memory_bytes: 1000,
			cpu_ms: 7_200_000,
			memory_avg_bytes: 250,
			memory_peak_bytes: 900,
			psi_cpu_ms: 360_000,
			psi_memory_ms: 0,
			psi_io_ms: 0,
			disk_read_bytes: 0,
			disk_write_bytes: 0,
			net_rx_bytes: 0,
			net_tx_bytes: 0,
			gate_runs: 4,
			gate_queue_ms: 2000,
			gate_run_ms: 10_000,
			admit_waits: 1,
			admit_wait_ms: 500,
		},
	]);
	await insert(db, "quota_samples", [
		{
			person: "a",
			host,
			resource: "core",
			at: "2026-11-30 10:05:00",
			limit: 5000,
			used: 1000,
			reset: "2026-11-30 11:00:00",
		},
		{
			person: "a",
			host,
			resource: "core",
			at: "2026-11-30 10:45:00",
			limit: 5000,
			used: 4000,
			reset: "2026-11-30 11:00:00",
		},
	]);
	await insert(db, "quota_requests", [{ person: "a", host, hour, requests: 120, partial: false }]);
	await insert(db, "cache_savings", [{ host, hour, cache: "tasks", hits: 9, misses: 1, saved_ms: 60_000, bytes: 0 }]);
	expect(
		await read(
			`SELECT cpu_utilization, memory_utilization, psi_cpu, gate_queue_ms_per_run, cache_hits, cache_saved_ms, core_headroom, graphql_headroom, github_requests FROM v_host_health WHERE host = '${host}'`,
		),
	).toEqual([
		{
			cpu_utilization: 0.5,
			memory_utilization: 0.25,
			psi_cpu: 0.1,
			gate_queue_ms_per_run: 500,
			cache_hits: 9,
			cache_saved_ms: 60000,
			core_headroom: 0.2,
			graphql_headroom: null,
			github_requests: 120,
		},
	]);
});

test("0012 rebuilds pulls in place, keeping its rows, a rerun leaves the same table, and 0017 refuses them without IDs", async () => {
	const other = await startClickHouse();
	try {
		const odb = { ...other.admin, database: DATABASE };
		const list = migrations();
		await migrate(
			other.admin,
			PASSWORD,
			list.filter((m) => m.version < 12),
		);
		const at = "2026-01-02T00:00:00.000Z";
		const before = [
			pull({ repository: "rebuild/a", number: 1, head_repository: "rebuild/a", updated_at: at }),
			pull({ repository: "rebuild/a", number: 2, state: "merged", merged_at: at, closed_at: at, updated_at: at }),
		];
		await insert(odb, "pulls", before);
		const read = () =>
			rows(odb, "SELECT number, state, head_repository, updated_at, rank FROM pulls FINAL ORDER BY number");
		const expected = [
			{
				number: 1,
				state: "open",
				head_repository: "rebuild/a",
				updated_at: "2026-01-02 00:00:00.000",
				rank: Date.parse(at) * 2,
			},
			{
				number: 2,
				state: "merged",
				head_repository: "",
				updated_at: "2026-01-02 00:00:00.000",
				rank: Date.parse(at) * 2 + 1,
			},
		];
		const before17 = list.filter((m) => m.version < 17);
		await migrate(other.admin, PASSWORD, before17);
		expect(await read()).toEqual(expected);
		for (const statement of statements(list.find((m) => m.version === 12)!.sql)) await exec(odb, statement);
		expect(await read()).toEqual(expected);
		// 0017 keys PRs by repository ID, so it refuses a store holding them without one rather than splitting them.
		await expect(migrate(other.admin, PASSWORD, list)).rejects.toThrow(
			/pulls holds rows from before repository IDs/,
		);
	} finally {
		other.stop();
	}
});
