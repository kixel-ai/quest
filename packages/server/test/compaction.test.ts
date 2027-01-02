// The compact quest history, the typed session columns, and the monthly tables answer what quest_snapshots,
// sessions.raw, and the unpartitioned tables did: fixtures/before-compaction.sql holds the old views as `old_*`.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { migrate, migrations, readonlyUser, statements } from "../src/migrate";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { type QuestState, storeTree } from "../src/shared/tree";
import { refreshViews, schemaBefore, sharedClickHouse, stopRefreshes } from "./clickhouse";
import { telemetry } from "./fixture";
import { admit, DAY, iso, pull, session, sha } from "./seed";

const PASSWORD = "reader-secret";
const NOW = Date.now();
/** Migrations before the quest history was compacted. */
const BEFORE = migrations().filter(({ version }) => version <= 18);
const MONTHLY = [
	"sessions",
	"workflow_jobs",
	"workflow_runs",
	"pulls",
	"review_runs",
	"review_rounds",
	"review_findings",
	"holds",
	"queue_snapshots",
];

type Database = Connection & { database: string };
let admin: Omit<Connection, "database">;
let shared: Database;
const created: string[] = [];

beforeAll(async () => {
	({ admin, db: shared } = await sharedClickHouse());
});

afterAll(async () => {
	for (const name of created) {
		await exec(admin, `DROP DATABASE IF EXISTS ${name}`);
		await exec(admin, `DROP USER IF EXISTS ${readonlyUser(name)}`);
		await exec(admin, `DROP ROLE IF EXISTS ${name}_reader`);
		await exec(admin, `DROP SETTINGS PROFILE IF EXISTS ${name}_reader`);
	}
});

/** A database of its own beside the shared one, holding only `list`'s tables. */
function database(name: string, list = BEFORE): Promise<Database> {
	created.push(`${shared.database}_${name}`);
	return schemaBefore(shared, `${shared.database}_${name}`, list);
}

/** Define the `old_*` views, which read quest_snapshots and sessions.raw. */
async function oldViews(db: Connection): Promise<void> {
	for (const sql of statements(readFileSync(join(import.meta.dir, "fixtures/before-compaction.sql"), "utf8")))
		await exec(db, sql);
}

/**
 * Hold two queries to the same rows, repeats included, as one statement, so both see the same instant and rows. Returns
 * how many there were.
 */
async function same(db: Connection, before: string, after: string): Promise<number> {
	const [diff] = await rows<{ rows: number; before: string[]; after: string[] }>(
		db,
		`SELECT sum(b + a) AS rows, groupArrayIf(3)(row, b > a) AS before, groupArrayIf(3)(row, a > b) AS after FROM (
			SELECT row, countIf(side = 0) AS b, countIf(side = 1) AS a FROM (
				SELECT toJSONString(tuple(*)) AS row, 0 AS side FROM (${before})
				UNION ALL SELECT toJSONString(tuple(*)), 1 FROM (${after})
			) GROUP BY row
		)`,
		{ final: "1", output_format_json_quote_64bit_integers: "0" },
	);
	expect({ before: diff!.before, after: diff!.after }, after).toEqual({ before: [], after: [] });
	return diff!.rows / 2;
}

/** Sums over floats depend on the order of their rows, so compare them to a billionth of a dollar. */
const SPEND = `* EXCEPT (sessions_state, spend, attributed_spend, sub_spend, attributed_sub_spend),
	finalizeAggregation(sessions_state) AS sessions, round(spend, 9) AS s, round(attributed_spend, 9) AS a,
	round(sub_spend, 9) AS ss, round(attributed_sub_spend, 9) AS sa`;
const QUESTS = ["v_quests", "v_milestones", "v_burndown"];

/** A session whose tokens only grow, as each flush of a session, or resume of a Claude one, sends it. */
const grown = (name: string, start: number, minutes: number, fields: Record<string, unknown> = {}) =>
	session({
		session: name,
		start: iso(start),
		end: iso(start + minutes * 60_000),
		cost: minutes,
		input_tokens: minutes,
		output_tokens: minutes,
		cache_read_tokens: minutes,
		cache_write_tokens: minutes,
		models: [
			{
				model: "claude-opus-5-5",
				effort: "high",
				input: minutes,
				cache_write: minutes,
				cache_read: minutes,
				output: minutes,
				cost: minutes,
				complete: true,
			},
		],
		...fields,
	});

/** What the bulk fixture lacks: rows from before repository IDs, and every way a row replaces an earlier one. */
async function awkward(db: Connection): Promise<void> {
	// Two repositories known only by name, holding the same paths at the same instants, and one of them renamed since.
	const legacy = (repository: string, commit: number, days: number, quests: Record<string, unknown>[]) => {
		const tree = { repository, repository_id: 0, commit: sha(commit), pushed_at: iso(NOW - days * DAY) };
		return {
			tree: { ...tree, quests: quests.length },
			quests: quests.map((quest) => ({
				...tree,
				milestone: "m0",
				title: "A quest",
				kind: "quest",
				state: "ready",
				state_after_schedule: "ready",
				requires: [],
				waits: [],
				claimed: false,
				...quest,
			})),
		};
	};
	const trees = [
		legacy("legacy/one", 1, 20, [
			{ path: "quest/m0/a.md", size: "S" },
			{ path: "quest/m0/b.md", size: "M", waits: ["old text"] },
		]),
		legacy("legacy/two", 1, 20, [{ path: "quest/m0/a.md", size: "XL", state: "claimed" }]),
		legacy("legacy/one", 2, 9, [{ path: "quest/m0/a.md", size: "L" }]),
		// The second push of one day empties a milestone the first held, and a path comes back once removed.
		legacy("legacy/two", 3, 5, [{ path: "quest/m1/c.md", milestone: "m1", size: null }]),
		legacy("legacy/two", 4, 5 - 1e-3, [{ path: "quest/m0/a.md", size: null, kind: "epic" }]),
		legacy("legacy/one", 5, 1, [
			{ path: "quest/m0/a.md", size: "L" },
			{ path: "quest/m0/b.md", size: "XS" },
		]),
		legacy("legacy/empty", 6, 30, [{ path: "quest/m0/a.md" }]),
		legacy("legacy/empty", 7, 3, []),
	];
	await insert(
		db,
		"quest_trees",
		trees.map(({ tree }) => tree),
	);
	await insert(
		db,
		"quest_snapshots",
		// A tree that failed before its marker left rows no reader ever took.
		[...trees, legacy("legacy/one", 8, 0.5, [{ path: "quest/m0/lost.md" }])].flatMap(({ quests }) => quests),
	);
	const month = new Date(NOW);
	const midnight = Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1);
	const unrouted = { size: null, model: null, effort: null };
	const flushes: Record<string, unknown>[][] = [
		// One session flushed three times, its last one past midnight on the 1st, so its versions span two months.
		[-50, -30, 10].map((end, i) => grown("flushed", midnight - 60 * 60_000, 60 + end, { cost: i + 1 })),
		// Three snapshots of a resumed Claude session.
		["r1", "r2", "r3"].map((name, i) => grown(name, NOW - 3 * DAY, 10 * (i + 1), { pulls: [i + 1] })),
		// Sizes from legacy repositories' quests, before, between and after their changes.
		[25, 15, 7, 2].flatMap((days, i) =>
			["legacy/one", "legacy/two"].flatMap((repository, r) =>
				["a", "b"].map((quest, q) =>
					grown(`${repository}/${i}/${quest}`, NOW - days * DAY + (i * 4 + r * 2 + q) * 1000, 1, {
						...unrouted,
						repository,
						repository_id: 0,
						quest: `quest/m0/${quest}.md`,
					}),
				),
			),
		),
		[
			grown("gaps", NOW - DAY / 2, 3, {
				harness: "codex",
				complete: false,
				unpriced_codes: ["missing_catalog_rate"],
				raw: JSON.stringify({
					models: [
						{ model: "new", unpricedCodes: ["missing_catalog_rate"] },
						{ model: null, unpricedCodes: ["missing_catalog_rate", "missing_usage"] },
						{ model: "priced", unpricedCodes: null },
						{ model: "plain" },
					],
					routing: { passed: null },
				}),
			}),
			grown("by its pull", NOW - DAY / 2, 1, { ...unrouted, harness: "agy", pulls: [3] }),
			grown("fell", NOW - DAY / 2 + 1, 3, { pulls: [3], raw: '{"routing":{"passed":[{"harness":"codex"}]}}' }),
		],
	];
	for (let i = 0; i < 3; i++)
		await insert(
			db,
			"sessions",
			flushes.flatMap((versions) =>
				versions.length > 3 || versions.length < 3 ? (i ? [] : versions) : [versions[i]!],
			),
		);
	// A run that failed twice and then went green on a rerun, beside one that stays red, each status its own delivery.
	await insert(db, "repository_names", [
		{ repository_id: 4242, name: "runs/repo", at: iso(NOW - 90 * DAY), source: "seed", default_branch: "main" },
	]);
	await insert(db, "app_repositories", [
		{ repository_id: 4242, installation: 1, admitted: true, at: iso(NOW - 90 * DAY) },
	]);
	const attempt = (run_id: number, run_attempt: number, path: string, conclusion: string | null, hours: number) => ({
		repository_id: 4242,
		run_id,
		run_attempt,
		workflow_path: path,
		event: "schedule",
		head_branch: "main",
		status: conclusion === null ? "in_progress" : "completed",
		conclusion,
		name: path,
		url: `https://github.com/runs/repo/actions/runs/${run_id}`,
		created_at: iso(NOW - hours * 3_600_000),
		updated_at: iso(NOW - hours * 3_600_000 + (conclusion === null ? 0 : 60_000)),
		delivery: "d",
	});
	for (const list of [
		[1, 2].flatMap((run) => ["fixed.yml", "red.yml"].map((path, i) => attempt(run * 10 + i, 1, path, null, 30 - run))),
		[1, 2].flatMap((run) =>
			["fixed.yml", "red.yml"].map((path, i) => attempt(run * 10 + i, 1, path, "failure", 30 - run)),
		),
		[attempt(20, 2, "fixed.yml", "success", 28)],
	])
		await insert(db, "workflow_runs", list);
	// The same job as its queued and completed deliveries, and the latter resent.
	const job = (fields: Record<string, unknown>) => ({
		repository_id: 4242,
		run_id: 20,
		run_attempt: 2,
		job_id: 1,
		job_name: "test",
		created_at: iso(NOW - 28 * 3_600_000),
		...fields,
	});
	for (const status of ["queued", "completed", "completed"])
		await insert(db, "workflow_jobs", [job({ status, conclusion: status === "completed" ? "success" : null })]);
	await insert(db, "pulls", [
		pull({ repository: "legacy/one", repository_id: 0, number: 1, quest: "quest/m0/a.md" }),
		pull({ number: 3, state: "merged", merged_at: iso(NOW - 10 * DAY), size: "M", opened_at: "2015-09-19T20:50:38Z" }),
	]);
	await insert(db, "holds", [
		{ repository_id: 1, number: 1, key: "k", harness: "claude", session: "s", person: "p", host: "h", at: iso(NOW) },
		{
			repository_id: 1,
			number: 1,
			key: "k",
			harness: "claude",
			session: "s",
			person: "p",
			host: "h",
			at: iso(NOW - 40 * DAY),
			gone_at: iso(NOW - 39 * DAY),
		},
	]);
}

test("every view reads the same after the migration as before it, and every table keeps its rows", async () => {
	const db = await database("history");
	await telemetry(db, 0.25, 30);
	await awkward(db);
	await insert(db, "host_snapshots", [
		{
			host: "h",
			started_at: NOW,
			incarnation: "i",
			sample: 1,
			captured_at: NOW,
			received_at: NOW,
			cadence_ms: 1,
			kind: "cpu",
			id: "",
			status: "ok",
			observed_at: NOW,
			epoch: "",
			state: null,
			metrics: [],
		},
	]);
	// Compare every retained field, including the named timing fields on either side of 0024.
	const held = async () =>
		Object.fromEntries(
			await Promise.all(
				[...MONTHLY, "host_observations"].map(
					async (table): Promise<[string, { rows: number; digest: string }[]]> => [
						table,
						await rows<{ rows: number; digest: string }>(
							db,
							`SELECT count() AS rows, sum(cityHash64(toJSONString(tuple(*)))) AS digest FROM (
							SELECT * ${
								table === "sessions"
									? `EXCEPT (fell, model_unpriced_codes, empty_poll_turns, empty_poll_tokens, idle_ms, timing),
								timing.wait_ms, timing.unknown_ms, timing.cpu_ms, timing.waits_by_kind_ms`
									: ""
							}
							FROM ${table} FINAL
						)`,
						),
					],
				),
			),
		);
	// The typed columns are the migration's first statement; without them the table's rows cannot be compared.
	const typed = statements(migrations()[19]!.sql)[0]!;
	expect(typed).toContain("ADD COLUMN IF NOT EXISTS fell");
	await exec(db, typed);
	const before = await held();
	for (const [table, [row]] of Object.entries(before)) expect(row!.rows, table).not.toBe(0);

	const retired = ["ui_host_saturation", "ui_host_workloads", "v_host_current", "v_host_history"];
	for (const view of retired) await exec(db, `CREATE VIEW ${view} AS SELECT host FROM host_metrics`);
	const retiredCacheViews = [
		"ui_host_cache_counts",
		"v_cache_repeats",
		"v_host_cache_estimates",
		"ui_host_cache_estimates",
	];
	for (const view of retiredCacheViews) await exec(db, `CREATE VIEW ${view} AS SELECT host FROM cache_savings`);
	const retiredUnusedViews = ["v_dispute_win_rates", "v_dispute_rulings", "v_host_observations"];
	for (const view of retiredUnusedViews) await exec(db, `CREATE VIEW ${view} AS SELECT host FROM host_observations`);
	await exec(db, "CREATE VIEW v_decision_convergence AS SELECT session FROM decisions");
	await exec(db, "CREATE VIEW ui_quota AS SELECT host FROM quota_samples");
	retired.push(
		...retiredCacheViews,
		...retiredUnusedViews,
		"v_decision_convergence",
		"ui_quota",
		"decisions",
		"quota_samples",
		"quota_requests",
	);
	const { applied } = await migrate(admin, PASSWORD, migrations(), { database: db.database });
	expect(applied).toEqual([19, 20, 21, 22, 23, 24, 25, 26]);
	expect(
		await rows(
			db,
			`SELECT name FROM system.tables WHERE database = currentDatabase() AND name IN ('${retired.join("','")}')`,
		),
	).toEqual([]);
	await stopRefreshes(db);
	expect(await held()).toEqual(before);
	expect(
		await rows(db, "SELECT name FROM system.tables WHERE database = currentDatabase() AND name LIKE '%_monthly'"),
	).toEqual([]);

	await oldViews(db);
	for (const view of QUESTS)
		expect(await same(db, `SELECT * FROM old_${view}`, `SELECT * FROM ${view}`), view).toBeGreaterThan(10);
	const sized = "harness, session, size, size_source, routed_size, cost, pulls, role, snapshots, fell_through";
	expect(
		await same(db, `SELECT ${sized} FROM old_v_sized_sessions`, `SELECT ${sized} FROM v_sized_sessions`),
	).toBeGreaterThan(1000);
	expect(
		await rows(db, "SELECT size_source, count() > 0 AS some FROM v_sized_sessions GROUP BY 1 ORDER BY 1"),
	).toHaveLength(4);
	const pulls = "* EXCEPT (total_cost), round(total_cost, 9) AS total";
	expect(
		await same(
			db,
			`SELECT ${pulls} FROM (SELECT * EXCEPT (plan_advice, advice_phase, advice_size) FROM old_ui_writer_pulls)`,
			`SELECT ${pulls} FROM ui_writer_pulls`,
		),
	).toBeGreaterThan(50);
	expect(await rows(db, "SELECT DISTINCT fell_through FROM ui_writer_pulls")).toHaveLength(2);
	expect(await same(db, `SELECT ${SPEND} FROM old_ui_spend`, `SELECT ${SPEND} FROM v_spend_windows`)).toBeGreaterThan(
		1000,
	);
	expect(await same(db, "SELECT * FROM old_ui_ingestion_health", "SELECT * FROM v_stream_freshness")).toBe(42);
	expect(
		await same(
			db,
			"SELECT * FROM old_unpriced_models",
			`SELECT coalesce(nullIf(m.model, ''), 'unknown') AS model, uniqExact(harness, session) AS sessions
			FROM v_sessions ARRAY JOIN model_unpriced_codes AS m
			WHERE end > now64(3) - INTERVAL 1 DAY AND has(m.codes, 'missing_catalog_rate') GROUP BY model`,
		),
	).toBe(2);
	expect(
		await same(
			db,
			"SELECT repository, workflow, event, failures, red_since, url FROM old_red_streaks",
			`SELECT repository, workflow, event, failures, toUnixTimestamp64Milli(red_since), url FROM v_workflow_red_streaks
			WHERE (failures >= 2 OR ships) AND latest_at >= now64(3) - INTERVAL 30 DAY`,
		),
	).toBe(1);

	// Views over the swapped tables still see what arrives after.
	await insert(db, "pulls", [pull({ repository: "after/swap", number: 1, merge_queue: true })]);
	expect(await rows(db, "SELECT merge_queue FROM pull_merge_queue FINAL WHERE merge_queue")).toEqual([
		{ merge_queue: true },
	]);
	await exec(
		db,
		`INSERT INTO host_snapshots SELECT * REPLACE (2 AS sample, assumeNotNull(observed_at) + 1 AS observed_at) FROM host_snapshots`,
	);
	expect(await rows(db, "SELECT host FROM host_observations FINAL")).toEqual([{ host: "h" }, { host: "h" }]);
});

/** Statements an interrupted run of a migration got through before the server started it over. */
async function interrupted(db: Database, version: number, count: number): Promise<void> {
	const migration = migrations()[version - 1]!;
	const run = async (list: string[]) => {
		for (const sql of list) await exec(db, sql);
	};
	const all = statements(migration.sql);
	await run(all.slice(0, count));
	await run(all);
}

test("retiring turn measurements preserves the remaining timing fields across a restart", async () => {
	const db = await database("timing", migrations().slice(0, 23));
	await insert(db, "sessions", [
		session({
			timing: { active_ms: 100, wait_ms: 110, unknown_ms: 120, cpu_ms: 2.5, waits_by_kind_ms: { pull: 110 } },
			idle_ms: 130,
			empty_poll_turns: 1,
			empty_poll_tokens: 400,
		}),
	]);
	await interrupted(db, 24, statements(migrations()[23]!.sql).length);
	expect(
		await rows(
			db,
			`SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'sessions'
			AND name IN ('idle_ms', 'empty_poll_turns', 'empty_poll_tokens')`,
		),
	).toEqual([]);
	expect(await rows(db, "SELECT timing FROM sessions")).toEqual([
		{ timing: { wait_ms: 110, unknown_ms: 120, cpu_ms: 2.5, waits_by_kind_ms: { pull: 110 } } },
	]);
});

test("a migration stopped after any statement starts over without losing a row", async () => {
	const digest = (db: Connection, table: string) =>
		rows(db, `SELECT count() AS rows, sum(cityHash64(toJSONString(tuple(*)))) AS digest FROM ${table} FINAL`);
	const history = ["quest_current", "quest_changes", "quest_daily_counts"];
	const partitioned = database("stopped").then(async (db) => {
		await awkward(db);
		const compact = statements(migrations()[18]!.sql);
		await interrupted(db, 19, 0);
		// ingested_at is copied from the tree, so a whole repeat writes the same rows.
		const once = await Promise.all(history.map((table) => digest(db, table)));
		for (let count = 1; count < compact.length; count++) await interrupted(db, 19, count);
		expect(await Promise.all(history.map((table) => digest(db, table)))).toEqual(once);

		// Each table is swapped the same way, so stop within the first two swaps: one plain, one read by a view.
		const swaps = statements(migrations()[19]!.sql);
		await exec(db, swaps[0]!);
		const whole = await Promise.all(MONTHLY.map((table) => digest(db, table)));
		const pulls = swaps.findIndex((sql) => sql.startsWith("CREATE OR REPLACE TABLE pulls_monthly"));
		for (const count of [1, 2, 3, 4, 5, 6].flatMap((n) => [n, pulls + n])) {
			await interrupted(db, 20, count);
			expect(await Promise.all(MONTHLY.map((table) => digest(db, table)))).toEqual(whole);
		}
	});
	// host_observations changes from a view to a table, so each stop needs the view back.
	const observations = [0, 1, 2, 3, 4, 5, 6].map(async (after) => {
		const db = await database(`observations_${after}`, migrations().slice(0, 20));
		const snapshot = (sample: number) =>
			exec(
				db,
				`INSERT INTO host_snapshots (host, started_at, incarnation, sample, captured_at, received_at, cadence_ms, kind, id, status, observed_at)
				VALUES ('h', 1, 'i', ${sample}, 1, 1, 1, 'cpu', '', 'ok', ${NOW} + ${sample})`,
			);
		await snapshot(1);
		const all = statements(migrations()[20]!.sql);
		const first = all.findIndex((sql) => sql.includes("CREATE OR REPLACE TABLE host_observations_expiring"));
		await interrupted(db, 21, first + after);
		await snapshot(2);
		await interrupted(db, 22, after + 2);
		await stopRefreshes(db);
		expect(await rows(db, "SELECT sample FROM host_observations FINAL ORDER BY sample")).toEqual([
			{ sample: 1 },
			{ sample: 2 },
		]);
	});
	await Promise.all([partitioned, ...observations]);
});

test("pushes stored in any order, repeated or not, read as their whole trees do", async () => {
	// A small LCG, so a failure reproduces.
	let seed = 11;
	const random = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return Math.floor((seed / 2 ** 31) * n);
	};
	const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;
	const db = shared;
	await oldViews(db);
	const repositories = [
		{ id: 0, name: "model/named" },
		{ id: 0, name: "model/other" },
		{ id: 77, name: "model/known" },
	];
	await admit(db, "model/known");
	const starts: Record<string, unknown>[] = [];
	const pushes = repositories.flatMap((repository, r) => {
		const tree = new Map<string, QuestState>();
		let at = NOW - 16 * DAY;
		return Array.from({ length: 14 }, (_, n) => {
			// Several pushes a day, and at times some days apart.
			at += pick([1000, 3_600_000, 5 * 3_600_000, 2 * DAY]);
			for (let edits = random(4); edits > 0; edits--) {
				const milestone = pick(["m0", "m1", "m2"]);
				const path = `quest/${milestone}/${pick(["a", "b", "c"])}.md`;
				if (random(3) === 0) tree.delete(path);
				else
					tree.set(path, {
						path,
						milestone,
						title: pick(["One", "Two"]),
						size: pick([null, "S", "L"]),
						kind: pick(["quest", "quest", "epic"]),
						state: pick(["ready", "claimed", "waiting"]),
						state_after_schedule: pick(["ready", "waiting", "blocked"]),
						scheduled_until: pick([null, "2099-01-01"]),
						requires: pick([[], ["quest/m0/a.md"]]),
						waits: [],
						wait_items: pick([
							[],
							[{ party: "Maintainer", kind: "prose" as const, pc: false, text: "x", choices: "[]" }],
						]),
					});
			}
			starts.push(
				...["a", "b"].map((quest, q) =>
					grown(`${repository.name}/${n}/${quest}`, at + random(DAY) + q, 1, {
						harness: "codex",
						repository: repository.name,
						repository_id: repository.id,
						quest: `quest/m0/${quest}.md`,
						size: null,
						model: null,
					}),
				),
			);
			return { repository, commit: sha(r * 100 + n), at: iso(at), quests: [...tree.values()] };
		});
	});
	await insert(db, "sessions", starts);
	// Mostly in order, with neighbours and strays swapped, and some sent again later.
	const order = [...pushes, ...pushes.filter(() => random(4) === 0)];
	for (let swaps = order.length; swaps > 0; swaps--) {
		const i = random(order.length);
		const j = Math.min(order.length - 1, i + 1 + random(6));
		[order[i], order[j]] = [order[j]!, order[i]!];
	}
	let compared = 0;
	for (const [i, { repository, commit, at, quests }] of order.entries()) {
		const tree = { repository: repository.name, repository_id: repository.id, commit, pushed_at: at };
		if (quests.length > 0)
			await insert(
				db,
				"quest_snapshots",
				quests.map((quest) => ({ ...tree, ...quest, claimed: quest.state === "claimed" })),
			);
		await storeTree(db, repository, commit, at, quests);
		if (i % 6 !== 0 && i !== order.length - 1) continue;
		for (const view of QUESTS) compared += await same(db, `SELECT * FROM old_${view}`, `SELECT * FROM ${view}`);
		const sized = "session, size, size_source";
		await same(db, `SELECT ${sized} FROM old_v_sized_sessions`, `SELECT ${sized} FROM v_sized_sessions`);
	}
	expect(compared).toBeGreaterThan(300);

	// A tree seen before changes nothing, whichever it is, and a small edit to a large one writes only itself.
	const written = async () => ({
		current: await rows(db, "SELECT * FROM quest_current FINAL ORDER BY ALL"),
		changes: await rows(db, "SELECT * FROM quest_changes FINAL ORDER BY ALL"),
	});
	const settled = await written();
	for (const { repository, commit, at, quests } of pushes) await storeTree(db, repository, commit, at, quests);
	expect(await written()).toEqual(settled);
	const large = Array.from(
		{ length: 500 },
		(_, n): QuestState => ({ ...pushes.flatMap((p) => p.quests)[0]!, path: `quest/m0/${n}.md` }),
	);
	const store = (n: number, quests: QuestState[]) =>
		storeTree(db, { id: 78, name: "model/large" }, sha(900 + n), iso(NOW - DAY + n), quests);
	await store(0, large);
	const base = await written();
	await store(1, [...large.slice(2), { ...large[1]!, size: "XL" }]);
	const edited = await written();
	const news = (key: "current" | "changes") => {
		const had = new Set(base[key].map((row) => JSON.stringify(row)));
		return edited[key].filter((row) => !had.has(JSON.stringify(row))).map(({ path, deleted }) => ({ path, deleted }));
	};
	const edit = [
		{ path: "quest/m0/0.md", deleted: true },
		{ path: "quest/m0/1.md", deleted: false },
	];
	expect({ current: news("current"), changes: news("changes") }).toEqual({ current: edit, changes: edit });
});

test("a refresh counts a resent, resumed or rerun row once, and stores what its view computes", async () => {
	const { db, reader } = await sharedClickHouse();
	await awkward(db);
	await admit(db, "kixel-ai/quest");
	await refreshViews(db);
	const stored = {
		"SELECT * FROM ui_ingestion_health": "SELECT * FROM v_stream_freshness",
		[`SELECT ${SPEND} FROM ui_spend`]: `SELECT ${SPEND} FROM v_spend_windows`,
		"SELECT * EXCEPT refreshed_at FROM workflow_red_streaks": "SELECT * FROM v_workflow_red_streaks",
	};
	for (const [read, computed] of Object.entries(stored))
		expect(await same(db, computed, read), read).toBeGreaterThan(0);
	// Three flushes, and three snapshots of one resumed session, each spend their last version's cost.
	expect(
		await rows(
			reader,
			`SELECT role, round(sum(spend), 9) AS usd, uniqExactMerge(sessions_state) AS sessions FROM ui_spend
			WHERE days = 7 AND repository = 'kixel-ai/quest' AND day = toDate(now64(3, 'UTC') - INTERVAL 3 DAY) GROUP BY role`,
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([{ role: "implementing", usd: 30, sessions: 1 }]);
	expect(await rows(reader, "SELECT cost FROM v_sessions WHERE session = 'flushed'")).toEqual([{ cost: 3 }]);
	expect(await rows(reader, "SELECT workflow, failures FROM workflow_red_streaks")).toEqual([
		{ workflow: "red.yml", failures: 2 },
	]);
	// A second refresh replaces the first.
	await refreshViews(db);
	for (const [read, computed] of Object.entries(stored)) await same(db, computed, read);

	// A stored column of another type would convert, not fail.
	for (const [table, view] of [
		["stream_freshness", "v_stream_freshness"],
		["spend_windows", "v_spend_windows"],
		["workflow_red_streaks", "v_workflow_red_streaks"],
	]) {
		const columns = (name: string) =>
			rows(
				db,
				`SELECT name, type FROM system.columns WHERE database = currentDatabase() AND table = '${name}' AND name != 'refreshed_at' ORDER BY position`,
			);
		expect(await columns(table!), table).toEqual(await columns(view!));
	}
});
