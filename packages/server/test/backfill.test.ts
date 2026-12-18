import { progressSql } from "../../cli/src/review-progress";
import { deflateRawSync } from "node:zlib";

import { beforeAll, expect, test } from "bun:test";

import * as archive from "../src/archive";
import {
	admitSnapshot,
	BACKFILL_HOST,
	type Entry,
	type Source,
	backfill,
	IMPORTED,
	type Sink,
	clickhouseSink,
	dirSource,
	modelsSize,
	snapshotRepositories,
	totals,
} from "../src/backfill";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";

const T0 = Date.parse("2026-11-20T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (n: number) => String(n).padStart(40, "0");
const QUEST = 1377544394;
const RIND = 1436343601;

let db: Connection;

beforeAll(async () => {
	({ db } = await sharedClickHouse());
});

/** A zip archive as `actions/upload-artifact` writes one: deflated files, sizes in the central directory. */
function zip(files: Record<string, string>): Uint8Array {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(files)) {
		const raw = Buffer.from(text);
		const data = deflateRawSync(raw);
		const path = Buffer.from(name);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(8, 8);
		local.writeUInt16LE(path.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(8, 10);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(path.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, path, data);
		centrals.push(central, path);
		offset += local.length + path.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** A session record as `quest` sends one; `routing` is left out, as senders before it did, unless given. */
const record = (session: string, fields: Record<string, unknown> = {}) => ({
	harness: "claude",
	session,
	parent: null,
	repository: "kixel-ai/quest",
	branch: "quest/m0/a",
	quest: "quest/m0/a.md",
	pulls: [7],
	role: "implementing",
	models: [
		{
			model: "claude-opus-5-5",
			effort: "high",
			input: 1,
			cacheWrite: 2,
			cacheRead: 3,
			output: 4,
			cost: 1.5,
			complete: true,
		},
	],
	cost: 1.5,
	complete: true,
	start: iso(T0),
	end: iso(T0 + 60_000),
	waits: [],
	gated: null,
	shell: null,
	split: null,
	...fields,
});

const culprit = {
	number: 5,
	merged: iso(T0),
	tier: "high",
	size: "M",
	writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
	reviewers: [],
};

const review = (number: number) => ({
	repository: "kixel-ai/quest",
	number,
	head: sha(number),
	base: { ref: "main", sha: sha(1) },
	risk: { tier: "medium", reason: "touches the CLI", classified: "medium", classifier: null, riskFile: "none" },
	outcome: "passed",
	rounds: [
		{
			harness: "codex",
			model: "gpt-5",
			effort: "high",
			seat: "pick",
			session: `r${number}`,
			round: 1,
			score: 9,
			rationale: "fine",
			findings: [],
		},
	],
});

/** A decision as senders before the field contract sent it, with an empty `outcome` and `disputes`. */
const decision = (index: number) => ({
	repository: "kixel-ai/quest",
	number: 7,
	session: "s1",
	index,
	at: iso(T0),
	title: "merge-pick question",
	actor: {
		role: "coordinating",
		harness: "claude",
		model: "claude-opus-5-5",
		effort: "high",
		arm: null,
		cohort: null,
	},
	category: "merge-pick",
	surfaced: true,
	recommended: null,
	picked: null,
	answer: "agreed",
	outcome: null,
	load: { prompts: 1, waiting: 0, answerMs: 1000 },
	disputes: [],
	rulesVersion: "abc1234",
});

const pull = (number: number, merged: boolean, fields: Record<string, unknown> = {}) => ({
	number,
	title: `PR ${number}`,
	draft: false,
	body: "Does a thing.\n\n## Models\n\n- Size: S\n",
	user: { login: "kixelated" },
	head: { ref: `quest/m0/p${number}`, sha: sha(number) },
	base: { ref: "main", repo: { default_branch: "main" } },
	created_at: iso(T0),
	updated_at: iso(T0 + 3_600_000),
	closed_at: iso(T0 + 3_600_000),
	merged_at: merged ? iso(T0 + 3_600_000) : null,
	...fields,
});

const run = (id: number, attempt: number, fields: Record<string, unknown> = {}) => ({
	id,
	name: "CI",
	event: "push",
	head_branch: "main",
	head_sha: sha(id),
	run_attempt: attempt,
	status: "completed",
	conclusion: "success",
	created_at: iso(T0),
	run_started_at: iso(T0),
	updated_at: iso(T0 + 600_000),
	repository: { full_name: "kixel-ai/rind" },
	...fields,
});

const metricsJson = (base: string) =>
	JSON.stringify({
		units: { instructions: "instructions" },
		samples: [
			{ metrics: { "bench::a": { instructions: { value: 100 } }, "bench::b": { instructions: { value: 7 } } } },
			// A paired comparison's base, which describes another commit.
			{ commit: base, metrics: { "bench::a": { instructions: { value: 90 } } } },
		],
	});

const junit = `<?xml version="1.0"?>
<testsuites><testsuite name="rind">
<testcase classname="rind::a" name="passes" time="0.5"/>
<testcase classname="rind::a" name="fails"><failure message="boom">trace</failure></testcase>
<testcase classname="rind::a" name="flakes"><flakyFailure message="once"/></testcase>
<testcase classname="rind::a" name="skips"><skipped/></testcase>
</testsuite></testsuites>`;

/** The bucket's entries by key; each key's stamp orders it, as the Worker's keys do. */
function bucket(): Map<string, Entry> {
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const append = (log: string, entry: Entry) =>
		objects.set(`log/${log}/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, entry);
	const seed = (log: string, table: string, body: unknown[]) =>
		objects.set(`log/${log}/0000000000000000-${table}-00000000.json`, {
			kind: "rows",
			at: T0,
			context: { table },
			body,
		});
	const post = (
		kind: string,
		body: unknown,
		context: unknown = { sender: 1, repositories: { "kixel-ai/quest": QUEST } },
	) => append("posts", { kind, at: T0 + stamp * 1000, context, body: JSON.stringify(body) });

	// The posts log: D1's rows from before it, then posts as sent.
	seed("posts", "session_records", [
		{
			harness: "claude",
			session: "s0",
			repository_id: QUEST,
			record: JSON.stringify(record("s0", { cost: 2, models: [{ ...record("s0").models[0], cost: 2 }] })),
		},
	]);
	seed("posts", "breakages", [
		{
			repository_id: QUEST,
			culprit: 5,
			fix: 6,
			incident: null,
			found: null,
			culprit_record: JSON.stringify(culprit),
			at: T0,
			sender: 1,
		},
	]);
	seed("posts", "session_models", [{ harness: "claude", session: "s0" }]);
	post("records", { records: [record("s1")], breakages: [] });
	// A resend replaces the first, with the routing later senders carry.
	post("records", {
		records: [
			record("s1", {
				cost: 3,
				models: [{ ...record("s1").models[0], cost: 3 }],
				routing: {
					size: "M",
					picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
					arm: null,
					cohort: null,
					passed: [],
				},
			}),
		],
		breakages: [{ repository: "kixel-ai/quest", culprit, fix: 8, incident: null, found: "check", at: iso(T0) }],
	});
	post("reviews", { runs: [review(7), review(8)], outcomes: [] });
	post("decision-records", { decisions: [decision(1), decision(2)] });
	post("heartbeat", { ended: [] }, { sender: 1, host: "desktop", repositories: {} });

	// A repository's log: D1's rows from before it, then GitHub's reads.
	seed(`repository/${RIND}`, "closed_pulls", [
		{
			repository_id: RIND,
			number: 1,
			title: "PR 1",
			url: "https://github.com/kixel-ai/rind/pull/1",
			author: "kixelated",
			base: "main",
			head_ref: "quest/m0/one",
			head_sha: sha(1),
			quest: "quest/m0/one.md",
			created_at: T0,
			closed_at: T0 + 1000,
			merged_at: T0 + 1000,
			size: "XS",
		},
	]);
	// Points sort before the runs and series they name.
	seed(`repository/${RIND}`, "metric_points", [
		{
			series_id: 1,
			run_id: 10,
			attempt: 1,
			artifact: "kixel-metrics",
			sample: 0,
			commit_sha: sha(10),
			at: T0,
			value: 5,
			lower: null,
			upper: null,
		},
		{
			series_id: 1,
			run_id: 10,
			attempt: 1,
			artifact: "kixel-metrics",
			sample: 1,
			commit_sha: sha(9),
			at: T0,
			value: 4,
			lower: null,
			upper: null,
		},
	]);
	seed(`repository/${RIND}`, "metric_runs", [
		{ repository_id: RIND, run_id: 10, attempt: 1, branch: "main", head_sha: sha(10), at: T0 },
	]);
	seed(`repository/${RIND}`, "metric_series", [
		{
			id: 1,
			repository_id: RIND,
			branch: "main",
			benchmark: "bench::old",
			measure: "instructions",
			unit: "instructions",
		},
	]);
	seed(`repository/${RIND}`, "run_pulls", [{ repository_id: RIND, id: 10, number: 1 }]);
	seed(`repository/${RIND}`, "runs", [
		{
			repository_id: RIND,
			id: 10,
			attempt: 1,
			workflow: "CI",
			event: "pull_request",
			head_branch: "quest/m0/one",
			head_sha: sha(10),
			conclusion: "failure",
			started_at: T0,
			jobs: JSON.stringify([{ completed: iso(T0 + 5000) }]),
		},
		{
			repository_id: RIND,
			id: 11,
			attempt: 1,
			workflow: "CI",
			event: "push",
			head_branch: "main",
			head_sha: sha(11),
			conclusion: null,
			started_at: T0,
			jobs: "[]",
		},
	]);
	const repo = (kind: string, body: unknown, context: unknown = null) =>
		append(`repository/${RIND}`, { kind, at: T0 + stamp * 1000, context, body });
	const closed = (number: number, merged: boolean) =>
		repo(
			"closed-pull",
			{ pull: pull(number, merged), reviews: [], events: [], files: [] },
			{ repository: { owner: "kixel-ai", name: "rind" }, own: [], landed: null },
		);
	closed(2, true);
	closed(3, false);
	closed(4, true);
	repo("pull-reopened", { pull: { number: 4 } });
	repo("hosted-closed-pull", { pull: pull(5, true) });
	repo("pull-scores", { number: 2, reviewers: [] });
	repo(
		"run",
		{ run: run(20, 1, { status: "in_progress", conclusion: null }), jobs: [] },
		{ linked: [2], defaultBranch: "main" },
	);
	repo("run", { run: run(20, 1), jobs: [] }, { linked: [2], defaultBranch: "main" });
	repo("run", { run: run(21, 1), jobs: [] }, { linked: [], defaultBranch: "main" });
	repo("run", { run: run(22, 1, { conclusion: "timed_out" }), jobs: [] }, { linked: [], defaultBranch: "main" });
	repo("run-gone", { id: 21, attempt: null }, { metrics: true });
	const attempt = (id: number, own = true) => ({
		id,
		attempt: 1,
		workflow: { id: 1, name: "CI" },
		branch: "main",
		sha: sha(id),
		at: T0,
		own,
	});
	repo(
		"metrics",
		{
			artifacts: [
				{
					id: 1,
					name: "kixel-metrics-linux",
					zip: base64(zip({ "test/junit.xml": junit, "bench/metrics.json": metricsJson(sha(19)) })),
				},
				// A second job keeps its own results, under the job its artifact names.
				{
					id: 2,
					name: "kixel-metrics-macos",
					zip: base64(
						zip({
							"test/junit.xml": junit.replace(
								'name="passes" time="0.5"/>',
								'name="passes"><failure/></testcase>',
							),
						}),
					),
				},
			],
			unreadable: null,
		},
		{ attempt: attempt(20), defaultBranch: "main", tests: 0 },
	);
	// The Worker refused a malformed file, so its attempt keeps no results.
	repo(
		"metrics",
		{
			artifacts: [{ id: 3, name: "kixel-metrics", zip: base64(zip({ "metrics.json": '{"smoke": 1}' })) }],
			unreadable: null,
		},
		{ attempt: attempt(22), defaultBranch: "main", tests: 0 },
	);
	// A fork's tests were never kept, though its points were.
	repo(
		"metrics",
		{
			artifacts: [
				{
					id: 4,
					name: "kixel-metrics",
					zip: base64(zip({ "junit.xml": junit, "metrics.json": metricsJson(sha(19)) })),
				},
			],
			unreadable: null,
		},
		{ attempt: { ...attempt(23, false), branch: "fork:main" }, defaultBranch: "main", tests: 0 },
	);
	repo("quests", { quests: [], milestones: [] });
	// A retired negative-ID log, whose entries are left as they are.
	objects.set("log/repository/-5/0001795900000000.json", { kind: "mystery", at: T0, context: null, body: null });
	return objects;
}

/** Each pass a second after the last, as passes run in turn. */
let pass = Date.UTC(2026, 11, 1);
const imported = (source: Source, sink: Sink) => backfill(source, sink, (pass += 1000));

const memory = (objects: Map<string, Entry>): Source => ({
	async *keys(prefix) {
		yield* [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
	},
	read: async (key) => JSON.stringify(objects.get(key)),
});

/** Admit every repository the imports named, as the App's seed admits the installed ones. */
const admitAll = () =>
	exec(
		db,
		"INSERT INTO app_repositories (repository_id,installation,admitted,at) SELECT DISTINCT repository_id, 1, true, '2000-01-01' FROM repository_names",
	);

/** Read `sql` once every named repository is admitted. */
const select = async (sql: string) => {
	await admitAll();
	return rows(db, sql);
};

test("the backfill imports every log once, and a second run changes nothing", async () => {
	const source = memory(bucket());
	const sink = clickhouseSink(db, 3);
	const report = await imported(source, sink);
	await sink.flush();
	expect(report.skipped).toEqual({
		"posts seed session_models (in its session record)": 1,
		"repository hosted-closed-pull": 1,
		"repository pull-scores": 1,
		"repository quests": 1,
		"repository run not finished when read": 1,
		"repository seed run not finished": 1,
		"repository seed metric point of another commit": 1,
		"repository metrics the Worker could not read": 1,
		"retired negative-ID repository log": 1,
	});
	await expect(totals(db)).rejects.toThrow("--admit <snapshot>");
	// The Worker indexed only kixel-ai/quest at the snapshot; another repository the log names stays out.
	await admitSnapshot(db, snapshotRepositories(`${QUEST}\n`));
	await expect(admitSnapshot(db, [QUEST])).rejects.toThrow("already holds admissions");
	const first = await totals(db);
	expect(first).toEqual({
		sessions: 2,
		cost: 5,
		merged: 2,
		breakages: 2,
		reviewRuns: 2,
		// bench::old from the seed, bench::a and bench::b on main and on the fork's branch.
		benchmarkSeries: 5,
		ciRuns: 3,
		tests: 8,
		decisions: 2,
	});
	// The legacy Worker's records carry no quest version; v_priced_sessions reads it through v_sessions.
	expect(
		await select("SELECT session, cost, size, rules_version, host FROM v_priced_sessions ORDER BY session"),
	).toEqual([
		{ session: "s0", cost: 2, size: null, rules_version: "unknown", host: BACKFILL_HOST },
		{ session: "s1", cost: 3, size: "M", rules_version: "unknown", host: BACKFILL_HOST },
	]);
	expect(await select("SELECT host FROM heartbeats FINAL")).toEqual([{ host: "desktop" }]);
	expect(
		await select("SELECT repository, number, state, quest, size, author FROM pulls FINAL ORDER BY number"),
	).toEqual([
		{
			repository: "kixel-ai/rind",
			number: 1,
			state: "merged",
			quest: "quest/m0/one.md",
			size: "XS",
			author: "kixelated",
		},
		{
			repository: "kixel-ai/rind",
			number: 2,
			state: "merged",
			quest: "quest/m0/p2.md",
			size: "S",
			author: "kixelated",
		},
		{
			repository: "kixel-ai/rind",
			number: 3,
			state: "closed",
			quest: "quest/m0/p3.md",
			size: "S",
			author: "kixelated",
		},
	]);
	expect(await select("SELECT run_id, status, number, event, ended_at FROM ci_runs FINAL ORDER BY run_id")).toEqual([
		{ run_id: 10, status: "failure", number: 1, event: "pull_request", ended_at: "2026-11-20 00:00:05.000" },
		{ run_id: 20, status: "success", number: 2, event: "push", ended_at: "2026-11-20 00:10:00.000" },
		{ run_id: 22, status: "failure", number: null, event: "push", ended_at: "2026-11-20 00:10:00.000" },
	]);
	const linux = [
		{ job: "linux", task: "test", test: "fails", status: "failed", duration_ms: null, message: "boom" },
		{ job: "linux", task: "test", test: "flakes", status: "flaky", duration_ms: null, message: "" },
		{ job: "linux", task: "test", test: "passes", status: "passed", duration_ms: 500, message: "" },
		{ job: "linux", task: "test", test: "skips", status: "skipped", duration_ms: null, message: "" },
	];
	expect(
		await select(
			"SELECT job, task, test, status, duration_ms, message FROM junit_results FINAL ORDER BY job, test",
		),
	).toEqual([
		...linux,
		...linux.map((t) => ({
			...t,
			job: "macos",
			...(t.test === "passes" ? { status: "failed", duration_ms: null } : {}),
		})),
	]);
	expect(
		await select("SELECT run_id, branch, benchmark, value FROM benchmarks FINAL ORDER BY run_id, benchmark"),
	).toEqual([
		{ run_id: 10, branch: "main", benchmark: "bench::old", value: 5 },
		{ run_id: 20, branch: "main", benchmark: "bench::a", value: 100 },
		{ run_id: 20, branch: "main", benchmark: "bench::b", value: 7 },
		{ run_id: 23, branch: "fork:main", benchmark: "bench::a", value: 100 },
		{ run_id: 23, branch: "fork:main", benchmark: "bench::b", value: 7 },
	]);
	expect(await select("SELECT ordinal FROM decisions FINAL ORDER BY ordinal")).toEqual([
		{ ordinal: 1 },
		{ ordinal: 2 },
	]);

	// Every row is stamped with its entry's time, so a second run replaces each with itself.
	const counts = async () =>
		select(
			"SELECT table, sum(rows) AS n FROM system.parts WHERE database = 'quest' AND active GROUP BY table ORDER BY table",
		);
	await select("OPTIMIZE TABLE sessions FINAL");
	const again = clickhouseSink(db);
	expect(await imported(source, again)).toEqual(report);
	await again.flush();
	expect(await totals(db)).toEqual(first);
	for (const table of [
		"sessions",
		"pulls",
		"ci_runs",
		"junit_results",
		"benchmarks",
		"decisions",
		"breakage_reports",
	])
		await select(`OPTIMIZE TABLE ${table} FINAL`);
	const optimized = await counts();
	expect(optimized.find((r) => r.table === "sessions")).toEqual({ table: "sessions", n: 2 });
	expect(optimized.find((r) => r.table === "junit_results")).toEqual({ table: "junit_results", n: 8 });
});

test("an unknown entry fails the whole import, naming its key", async () => {
	const objects = new Map<string, Entry>([
		["log/posts/0001795900000001.json", { kind: "mystery", at: T0, context: null, body: "{}" }],
	]);
	await expect(
		imported(memory(objects), { insert: async () => {}, remove: async () => {}, newest: async () => null }),
	).rejects.toThrow("log/posts/0001795900000001.json: the posts log holds an unknown kind mystery");
	for (const [fields, error] of [
		[{ outcome: "reworked" }, "a legacy outcome"],
		[{ disputes: [{}] }, "legacy disputes"],
	] as const) {
		const kept = new Map<string, Entry>([
			[
				"log/posts/0001795900000001.json",
				{
					kind: "decision-records",
					at: T0,
					context: null,
					body: JSON.stringify({ decisions: [{ ...decision(1), ...fields }] }),
				},
			],
		]);
		await expect(
			imported(memory(kept), { insert: async () => {}, remove: async () => {}, newest: async () => null }),
		).rejects.toThrow(error);
	}
});

test("archives read as the Worker read them", () => {
	const files = archive.unzip(zip({ "a/b/junit.xml": junit, "metrics.json": metricsJson(sha(2)) }));
	expect(archive.reports(files.names, "root").map(({ task, crate }) => ({ task, crate }))).toEqual([
		{ task: "a", crate: "b" },
		{ task: "root", crate: "" },
	]);
	expect(() => archive.reports(archive.unzip(zip({ "a/b/c/junit.xml": junit })).names, "root")).toThrow(
		archive.Unreadable,
	);
	expect(() => archive.unzip(new Uint8Array([1, 2, 3]))).toThrow(archive.Unreadable);
	expect(archive.benchmarks(metricsJson(sha(2)), sha(1)).points.map((p) => [p.benchmark, p.value])).toEqual([
		["bench::a", 100],
		["bench::b", 7],
	]);
	for (const bad of [
		'{"smoke": 1}',
		'{"units": {}, "samples": []}',
		'{"units": {"m": "u"}, "samples": [{"metrics": {"b": {"m": {"value": 5, "upper_value": 1}}}}]}',
		'{"units": {"m": "u"}, "samples": [{"metrics": {"b": {"x": {"value": 5}}}}]}',
	])
		expect(() => archive.benchmarks(bad, sha(1))).toThrow(archive.Unreadable);
	expect(archive.tests('<testsuite name="s"><testcase name="t" time="1.25"/></testsuite>', "task", "").tests).toEqual(
		[{ task: "task", crate: "", suite: "s", test: "t", status: "passed", durationMs: 1250, message: "" }],
	);
	for (const bad of ["<report/>", "<testsuite><testcase/></testsuite>", "<!DOCTYPE x><testsuite/>", "<testsuite>"])
		expect(() => archive.tests(bad, "task", "")).toThrow(archive.Unreadable);
});

test("a PR body's size is its `## Models` entry", () => {
	expect(modelsSize("## Models\n\n- Size: L\n- Implementer: x")).toBe("L");
	expect(modelsSize("## Models\n\n- Size: huge\n")).toBeNull();
	expect(modelsSize("## Summary\n\nSize: L\n\n## Models\n\n- Implementer: x\n")).toBeNull();
});

test("Worker replay trusts only push-verified writer IDs recorded for each repository", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	const repositories = { "kixel-ai/quest": QUEST, "kixel-ai/rind": RIND };
	const append = (runs: unknown[], context: object) => {
		objects.set(`log/posts/${1795900000000000 + objects.size}.json`, {
			kind: "reviews",
			at: T0,
			context: { sender: 1, repositories, writers: [QUEST], ...context },
			body: JSON.stringify({ runs, outcomes: [] }),
		});
	};
	append([review(7), { ...review(8), repository: "kixel-ai/rind" }], { pushVerified: true });
	// The same uploader loses push access and reposts a turn. Only telemetry may change.
	const checkpoint = {
		round: 3,
		locked: false,
		remaining: 1,
		afkUnlocked: true,
		answered: ["codex:old:2"],
		scores: {},
	};
	append([{ ...review(11), status: "SC_11", order: 11, checkpoint }], { pushVerified: true });
	append([{ ...review(11), level: "XL" }], { pushVerified: true, writers: [] });
	append([review(9)], {});
	append([review(10)], { pushVerified: true, repositories: {} });
	for (let replay = 0; replay < 2; replay++) {
		const sink = clickhouseSink(db);
		await imported(memory(objects), sink);
		await sink.flush();
		expect(await rows(db, "SELECT number, level FROM verified_review_runs FINAL ORDER BY number")).toEqual([
			{ number: 7, level: null },
			{ number: 11, level: null },
		]);
		const progress = await rows<{ checkpoint: string }>(
			db,
			progressSql({ repository: "kixel-ai/quest", repositoryId: QUEST, number: 11 }),
		);
		expect(progress).toMatchObject([{ turn: "codex:r11:1", level: null, status: "SC_11" }]);
		expect(JSON.parse(progress[0]!.checkpoint)).toEqual(checkpoint);
		expect(await rows(db, "SELECT number, push_verified FROM v_review_runs ORDER BY number")).toEqual([
			{ number: 7, push_verified: true },
			{ number: 8, push_verified: false },
			{ number: 9, push_verified: null },
			{ number: 10, push_verified: null },
			{ number: 11, push_verified: false },
		]);
	}
});

test("imported sessions and reviews keep the repository ID and post time of their entry, not its replay order", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const append = (at: number, kind: string, body: unknown, repositories: Record<string, number>) =>
		objects.set(`log/posts/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, {
			kind,
			at,
			context: { sender: 1, repositories },
			body: JSON.stringify(body),
		});
	append(T0 + 10_000, "reviews", { runs: [review(7)], outcomes: [] }, { "kixel-ai/quest": QUEST });
	// The Worker's clock went back, so replay versions this one after the first, while it was posted earlier.
	append(T0 + 5_000, "reviews", { runs: [review(8)], outcomes: [] }, {});
	append(T0 + 4_000, "records", { records: [record("s7")], breakages: [] }, { "kixel-ai/quest": QUEST });
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	const at = (ms: number) => iso(ms).replace("T", " ").replace("Z", "");
	expect(
		await rows(
			db,
			"SELECT number, repository_id, toString(named_at) AS named_at FROM review_runs FINAL ORDER BY number",
			{
				output_format_json_quote_64bit_integers: "0",
			},
		),
	).toEqual([
		{ number: 7, repository_id: QUEST, named_at: at(T0 + 10_000) },
		{ number: 8, repository_id: 0, named_at: at(T0 + 5_000) },
	]);
	expect(
		await rows(db, "SELECT DISTINCT number, repository_id FROM review_rounds FINAL ORDER BY number", {
			output_format_json_quote_64bit_integers: "0",
		}),
	).toEqual([
		{ number: 7, repository_id: QUEST },
		{ number: 8, repository_id: 0 },
	]);
	expect(
		await rows(db, "SELECT session, repository_id, toString(named_at) AS named_at FROM sessions FINAL", {
			output_format_json_quote_64bit_integers: "0",
		}),
	).toEqual([{ session: "s7", repository_id: QUEST, named_at: at(T0 + 4_000) }]);
});

test("replay follows the Worker's log order, merges, links, and takes back lost runs on a later import", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const append = (log: string, entry: Entry) =>
		objects.set(`log/${log}/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, entry);
	const context = { sender: 1, repositories: { "kixel-ai/quest": QUEST } };
	const post = (at: number, body: unknown) =>
		append("posts", { kind: "records", at, context, body: JSON.stringify(body) });
	const breakage = (fields: Record<string, unknown>) => ({
		repository: "kixel-ai/quest",
		culprit,
		fix: 9,
		incident: null,
		found: "check",
		at: iso(T0),
		...fields,
	});
	// The Worker's clock went back: the later append wins though its time is earlier.
	post(T0 + 10_000, { records: [record("s9", { routing: null })], breakages: [breakage({})] });
	post(T0 + 5_000, {
		records: [record("s9", { routing: null, cost: 2, models: [{ ...record("s9").models[0], cost: 2 }] })],
		// A fix closing an incident absorbs its copy naming none, keeping when that was found.
		breakages: [breakage({ incident: "inc-1", found: null, at: iso(T0 + 1000) })],
	});
	// A later report of the incident keeps when it was first found, and fills in its finder.
	post(T0 + 20_000, {
		records: [],
		breakages: [breakage({ incident: "inc-1", found: "person", at: iso(T0 + 9000) })],
	});
	append("posts", { kind: "unsent", at: T0, context: null, body: null });
	const repo = (kind: string, body: unknown, ctx: unknown = null) =>
		append(`repository/${RIND}`, { kind, at: T0 + stamp * 1000, context: ctx, body });
	repo("run", { run: run(30, 1), jobs: [] }, { linked: [], defaultBranch: "main" });
	// GitHub dropped the closed PR's link on a later read.
	repo("run", { run: run(31, 1), jobs: [] }, { linked: [4], defaultBranch: "main" });
	repo("run", { run: run(31, 1), jobs: [] }, { linked: [], defaultBranch: "main" });
	repo("unsent", null);
	// More benchmark points than one CI post takes.
	const many = Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`b${i}`, { m: { value: i } }]));
	repo(
		"metrics",
		{
			artifacts: [
				{
					id: 1,
					name: "kixel-metrics",
					zip: base64(
						zip({ "metrics.json": JSON.stringify({ units: { m: "u" }, samples: [{ metrics: many }] }) }),
					),
				},
			],
			unreadable: null,
		},
		{
			attempt: {
				id: 30,
				attempt: 1,
				workflow: { id: 1, name: "CI" },
				branch: "main",
				sha: sha(30),
				at: T0,
				own: true,
			},
			defaultBranch: "main",
			tests: 0,
		},
	);
	const run1 = clickhouseSink(db);
	const first = await imported(memory(objects), run1);
	await run1.flush();
	expect(first.skipped).toEqual({ "posts unsent": 1, "repository unsent": 1 });
	expect(await select("SELECT cost FROM sessions FINAL")).toEqual([{ cost: 2 }]);
	expect(await select("SELECT fix, incident, found, at FROM v_breakages ORDER BY incident")).toEqual([
		{ fix: 9, incident: "inc-1", found: "person", at: "2026-11-20 00:00:00.000" },
	]);
	expect(await select("SELECT run_id, number FROM ci_runs FINAL ORDER BY run_id")).toEqual([
		{ run_id: 30, number: null },
		{ run_id: 31, number: 4 },
	]);
	expect(await select("SELECT count() AS n FROM benchmarks FINAL")).toEqual([{ n: 10_001 }]);

	// GitHub loses the run after the first import: the second takes it and its results back.
	repo("run-gone", { id: 30, attempt: null }, { metrics: true });
	// A job of run 31 posts live, so the second import drops the whole-attempt row it imported.
	const live = clickhouseSink(db);
	await live.insert("ci_runs", [
		{
			repository: "kixel-ai/rind",
			run_id: 31,
			attempt: 1,
			workflow: "CI",
			job: "macos",
			event: "push",
			branch: "main",
			commit: sha(31),
			number: null,
			status: "success",
			started_at: iso(T0),
			ended_at: iso(T0),
			host: "github-actions",
		},
	]);
	await live.flush();
	const run2 = clickhouseSink(db);
	const second = await imported(memory(objects), run2);
	await run2.flush();
	expect(second.removed).toEqual({ breakage_reports: 1, ci_runs: 1, junit_results: 1, benchmarks: 1 });
	expect(await select("SELECT run_id, job FROM ci_runs FINAL")).toEqual([{ run_id: 31, job: "macos" }]);
	expect(await select("SELECT count() AS n FROM benchmarks FINAL")).toEqual([{ n: 0 }]);
});

test("an attempt whose reports inflate past the Worker's budget keeps no results", () => {
	const big = "x".repeat(archive.FILES + 1);
	const files = archive.unzip(zip({ "junit.xml": big }));
	expect(() => files.read("junit.xml", { left: archive.FILES })).toThrow(archive.Unreadable);
});

test("a later import replaces the last one's reports, an incident hides its copy naming none, and a live run stays", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const append = (log: string, entry: Entry) =>
		objects.set(`log/${log}/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, entry);
	const fix = (incident: string | null) => ({
		repository: "kixel-ai/quest",
		culprit,
		fix: 9,
		incident,
		found: "check",
		at: iso(T0),
	});
	const post = (body: unknown) =>
		append("posts", {
			kind: "records",
			at: T0 + stamp,
			context: { sender: 1, repositories: { "kixel-ai/quest": 77 } },
			body: JSON.stringify(body),
		});
	post({ records: [], breakages: [fix(null)] });
	append(`repository/${RIND}`, {
		kind: "run",
		at: T0 + stamp,
		context: { linked: [], defaultBranch: "main" },
		body: { run: run(40, 1), jobs: [] },
	});
	const once = async () => {
		const sink = clickhouseSink(db);
		const report = await imported(memory(objects), sink);
		await sink.flush();
		return report;
	};
	await once();
	expect(await select("SELECT incident FROM v_breakages")).toEqual([{ incident: "" }]);
	// The job's own post of its run, after the first import.
	const sink = clickhouseSink(db);
	await sink.insert("ci_runs", [
		{
			repository: "kixel-ai/rind",
			run_id: 41,
			attempt: 1,
			workflow: "CI",
			job: "linux",
			event: "push",
			branch: "main",
			commit: sha(41),
			number: null,
			status: "success",
			started_at: iso(T0),
			ended_at: iso(T0),
			host: "github-actions",
		},
	]);
	await sink.flush();
	post({ records: [], breakages: [fix("inc-2")] });
	append(`repository/${RIND}`, { kind: "run-gone", at: T0 + stamp, context: null, body: { id: 40, attempt: null } });
	append(`repository/${RIND}`, { kind: "run-gone", at: T0 + stamp, context: null, body: { id: 41, attempt: null } });
	expect((await once()).removed).toEqual({ breakage_reports: 1, ci_runs: 2 });
	expect(await select("SELECT incident FROM v_breakages")).toEqual([{ incident: "inc-2" }]);
	expect(await select("SELECT incident FROM breakage_reports FINAL ORDER BY incident")).toEqual([
		{ incident: "" },
		{ incident: "inc-2" },
	]);
	expect(await select("SELECT run_id, host FROM ci_runs FINAL")).toEqual([{ run_id: 41, host: "github-actions" }]);
});

test("an imported result goes only where the same result landed live", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const append = (log: string, entry: Entry) =>
		objects.set(`log/${log}/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, entry);
	append("posts", {
		kind: "records",
		at: T0,
		context: { sender: 1 },
		body: JSON.stringify({ records: [], breakages: [] }),
	});
	const repo = (kind: string, body: unknown, context: unknown) =>
		append(`repository/${RIND}`, { kind, at: T0 + stamp, context, body } as Entry);
	repo("run", { run: run(50, 1), jobs: [] }, { linked: [], defaultBranch: "main" });
	const report = { "test/junit.xml": junit, "bench/metrics.json": metricsJson(sha(49)) };
	repo(
		"metrics",
		{
			artifacts: ["windows-X64", "windows-ARM64"].map((job, id) => ({
				id,
				name: `kixel-metrics-${job}`,
				zip: base64(zip(report)),
			})),
			unreadable: null,
		},
		{
			attempt: {
				id: 50,
				attempt: 1,
				workflow: { id: 1, name: "CI" },
				branch: "main",
				sha: sha(50),
				at: T0,
				own: true,
			},
			defaultBranch: "main",
			tests: 0,
		},
	);
	// windows-X64's post landed only its first batch, one test and one benchmark point; windows-ARM64's never landed.
	const live = clickhouseSink(db);
	const key = { repository: "kixel-ai/rind", run_id: 50, attempt: 1, job: "windows-X64" };
	await live.insert("ci_runs", [
		{
			...key,
			workflow: "CI",
			event: "push",
			branch: "main",
			commit: sha(50),
			number: null,
			status: "success",
			started_at: iso(T0 + 1000),
			ended_at: iso(T0 + 2000),
			host: "github-actions",
		},
	]);
	await live.insert("junit_results", [
		{
			...key,
			started_at: iso(T0 + 1000),
			branch: "main",
			commit: sha(50),
			task: "test",
			suite: "rind::a",
			test: "passes",
			status: "passed",
		},
	]);
	await live.insert("benchmarks", [
		{
			...key,
			branch: "main",
			commit: sha(50),
			at: iso(T0 + 1500),
			benchmark: "bench::a",
			measure: "instructions",
			unit: "instructions",
			value: 101,
		},
	]);
	await live.flush();
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	expect(await select("SELECT job, host FROM ci_runs FINAL")).toEqual([
		{ job: "windows-X64", host: "github-actions" },
	]);
	// Without FINAL, so an imported copy of the live test would show even where the two did not replace each other.
	expect(
		await select(
			`SELECT job, test, ${IMPORTED} AS imported FROM junit_results WHERE job = 'windows-X64' ORDER BY test`,
		),
	).toEqual([
		{ job: "windows-X64", test: "fails", imported: 1 },
		{ job: "windows-X64", test: "flakes", imported: 1 },
		{ job: "windows-X64", test: "passes", imported: 0 },
		{ job: "windows-X64", test: "skips", imported: 1 },
	]);
	expect(await select("SELECT job, count() AS n FROM junit_results FINAL GROUP BY job ORDER BY job")).toEqual([
		{ job: "windows-ARM64", n: 4 },
		{ job: "windows-X64", n: 4 },
	]);
	// The live point is at the job's own time, not the Worker's, so only the delete keeps it from counting twice.
	expect(await select("SELECT job, benchmark, value FROM benchmarks ORDER BY job, benchmark")).toEqual([
		{ job: "windows-ARM64", benchmark: "bench::a", value: 100 },
		{ job: "windows-ARM64", benchmark: "bench::b", value: 7 },
		{ job: "windows-X64", benchmark: "bench::a", value: 101 },
		{ job: "windows-X64", benchmark: "bench::b", value: 7 },
	]);
});

test("an archive lists its files in path order, whatever order it was written in", () => {
	expect(archive.unzip(zip({ "b/metrics.json": "{}", "a/b/junit.xml": "", "a/metrics.json": "{}" })).names).toEqual([
		"a/b/junit.xml",
		"a/metrics.json",
		"b/metrics.json",
	]);
});

test("a report's stored test bytes follow the Worker's charge", () => {
	// A test that failed twice is charged twice; the merged pass once.
	const { tests, failures } = archive.tests(
		`<testsuite name="s">
		<testcase name="a"><failure/></testcase><testcase name="a"><failure/></testcase>
		<testcase name="b"><flakyFailure/></testcase><testcase name="c"/><testcase name="d"><skipped/></testcase>
		</testsuite>`,
		"t",
		"",
	);
	expect(failures.length).toBe(3);
	// Three failing rows of 64 + 1 bytes each, with their 4-byte names; one passes row; one 16-byte hash.
	expect(archive.storedTests(tests, failures, "k")).toBe(3 * 65 + 12 + 65 + 16);
});

test("live rows outrank imported ones, the index closes a host's incident, and seeds take names from later posts", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const append = (entry: Entry) =>
		objects.set(`log/posts/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, entry);
	const OTHER = 42;
	// A seeded breakage of a repository that only a later post names.
	objects.set("log/posts/0000000000000000-breakages-00000000.json", {
		kind: "rows",
		at: T0,
		context: { table: "breakages" },
		body: [
			{
				repository_id: OTHER,
				culprit: null,
				fix: null,
				incident: "inc-3",
				found: "canary",
				culprit_record: null,
				at: T0,
				sender: 1,
			},
		],
	});
	// The Worker's own `## Caused by` read closes it, from a context that records no `maintains`.
	append({
		kind: "records",
		at: T0 + 10,
		context: { sender: 0, repositories: { "kixel-ai/other": OTHER } },
		body: JSON.stringify({
			records: [record("s7", { routing: null })],
			breakages: [
				{ repository: "kixel-ai/other", culprit, fix: 11, incident: "inc-3", found: null, at: iso(T0 + 10) },
			],
		}),
	});
	const sink = clickhouseSink(db);
	// The live post of the same session, which the server took before this import ran.
	await sink.insert("sessions", [
		{ ...(await import("./seed")).session({ session: "s7", cost: 7, host: "laptop" }) },
	]);
	await sink.flush();
	await imported(memory(objects), sink);
	await sink.flush();
	expect(await select("SELECT cost, host FROM sessions FINAL")).toEqual([{ cost: 7, host: "laptop" }]);
	expect(await select("SELECT repository, incident, fix, found FROM v_breakages")).toEqual([
		{ repository: "kixel-ai/other", incident: "inc-3", fix: 11, found: "canary" },
	]);
	expect(await select("SELECT min(ingested_at) < '2000-01-01' AS old FROM breakage_reports")).toEqual([{ old: 1 }]);
});

test("a long test id is cut as the Worker cut it", async () => {
	const long = "x".repeat(2000);
	const id = archive.workerId("suite", long);
	const whole = `suite::${long}`;
	const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(whole)))
		.getBigUint64(0)
		.toString(16)
		.padStart(16, "0");
	expect(id).toBe(`${whole.slice(0, 1007)}#${digest}`);
	expect(archive.workerId("", "a \tb")).toBe("a b");
});

test("a report naming no incident joins the incident that chose its culprit and fix, and a host's revision wins", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const post = (sender: number, breakage: Record<string, unknown>) =>
		objects.set(`log/posts/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + stamp,
			context: { sender, repositories: { "kixel-ai/quest": QUEST } },
			body: JSON.stringify({ records: [], breakages: [breakage] }),
		});
	const fix = (fixNumber: number | null, incident: string | null, said: Record<string, unknown> = {}) => ({
		repository: "kixel-ai/quest",
		culprit,
		fix: fixNumber,
		incident,
		found: "check",
		at: iso(T0),
		...said,
	});
	post(1, fix(20, null));
	post(2, fix(20, "inc-a"));
	post(0, fix(21, null));
	post(1, fix(21, "inc-b"));
	// The incident's copy comes first: the later report naming none still joins it.
	post(1, fix(22, "inc-c"));
	post(2, fix(22, null));
	// A host naming an incident for a merged fix's own line cannot override what the line says.
	post(0, fix(23, null, { severity: "high" }));
	post(1, fix(23, "inc-d", { found: "person", severity: "low" }));
	// Once a later merged fix takes the incident over, the first fix's own line stays its own breakage.
	post(0, fix(24, null));
	post(1, fix(24, "inc-e"));
	post(0, fix(25, "inc-e"));
	// A host correcting an incident's culprit under the same observation time: the later post wins.
	post(1, fix(null, "inc-f", { culprit: { ...culprit, number: 120 } }));
	post(1, fix(null, "inc-f", { culprit: { ...culprit, number: 115 } }));
	// Another host's later correction wins too, whatever the two senders' IDs.
	post(200, fix(null, "inc-g", { culprit: { ...culprit, number: 120 } }));
	post(100, fix(null, "inc-g", { culprit: { ...culprit, number: 115 } }));
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	expect(await select("SELECT incident, culprit, fix, found, severity FROM v_breakages ORDER BY incident")).toEqual([
		{ incident: "", culprit: 5, fix: 24, found: "check", severity: null },
		{ incident: "inc-a", culprit: 5, fix: 20, found: "check", severity: null },
		{ incident: "inc-b", culprit: 5, fix: 21, found: "check", severity: null },
		{ incident: "inc-c", culprit: 5, fix: 22, found: "check", severity: null },
		{ incident: "inc-d", culprit: 5, fix: 23, found: "check", severity: "high" },
		{ incident: "inc-e", culprit: 5, fix: 25, found: "check", severity: null },
		{ incident: "inc-f", culprit: 115, fix: 0, found: "check", severity: null },
		{ incident: "inc-g", culprit: 115, fix: 0, found: "check", severity: null },
	]);
});

test("an incident's replacement belongs to the fix that names it, and each field follows landing order", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const post = (
		fix: number,
		incident: string,
		replaces?: number,
		sender: number | null = 1,
		said: Record<string, unknown> = { found: "check" },
	) =>
		objects.set(`log/posts/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + stamp,
			context: { sender, repositories: { "kixel-ai/quest": QUEST } },
			body: JSON.stringify({
				records: [],
				breakages: [
					{
						repository: "kixel-ai/quest",
						culprit,
						fix,
						incident,
						found: null,
						...said,
						at: iso(T0),
						...(replaces === undefined ? {} : { replaces }),
					},
				],
			}),
		});
	post(30, "inc-a", 4);
	// A different fix naming none clears it.
	post(31, "inc-a");
	post(40, "inc-b", 5);
	post(41, "inc-b", 6);
	// The Worker logged a newer-merged fix before an older one: the newer one keeps the incident and its replacement.
	post(51, "inc-c", 7);
	post(50, "inc-c");
	// A fix the merge queue landed, closed unmerged, orders by when it closed.
	post(61, "inc-d", 8);
	post(62, "inc-d");
	post(60, "inc-d", 9);
	// The index's own read outranks a host's later-merged fix.
	post(71, "inc-e", 10);
	post(70, "inc-e", undefined, null);
	// Among the index's fixes, the later-merged one still takes the incident from the older.
	post(82, "inc-f");
	post(80, "inc-f", undefined, null);
	post(81, "inc-f", 11, null);
	// Logged newest first: the finder and severity come from the latest-merged fix naming them.
	post(92, "inc-g", undefined, 1, {});
	post(90, "inc-g", undefined, 1, { found: "check", severity: "low" });
	post(91, "inc-g", undefined, 1, { found: "reviewer", reviewer: "Pullfrog", severity: "high" });
	// A host's severity is only a fallback for the index's: a later index fix still names its own.
	post(102, "inc-h", undefined, 1, { severity: "high" });
	post(100, "inc-h", undefined, null, {});
	post(101, "inc-h", undefined, null, { severity: "low" });
	// A fix whose landing is unknown orders by when its report observed the breakage, before any landing here.
	post(111, "inc-i", undefined, 1, { severity: "low" });
	post(112, "inc-i", undefined, 1, { severity: "high" });
	post(110, "inc-i", undefined, 1, { severity: "medium" });
	const closed = (number: number, merged: number) =>
		objects.set(`log/repository/${QUEST}/${String(1795900000000 + number).padStart(16, "0")}.json`, {
			kind: "closed-pull",
			at: T0 + number,
			context: { repository: { owner: "kixel-ai", name: "quest" }, own: [], landed: null },
			body: { pull: pull(number, true, { merged_at: iso(merged) }), reviews: [], events: [], files: [] },
		});
	closed(50, T0 + 1000);
	closed(51, T0 + 2000);
	closed(60, T0 + 1000);
	closed(61, T0 + 2000);
	objects.set(`log/repository/${QUEST}/${String(1795900000000 + 62).padStart(16, "0")}.json`, {
		kind: "closed-pull",
		at: T0 + 62,
		context: { repository: { owner: "kixel-ai", name: "quest" }, own: [], landed: null },
		body: { pull: pull(62, false, { closed_at: iso(T0 + 3000) }), reviews: [], events: [], files: [] },
	});
	closed(70, T0 + 1000);
	closed(71, T0 + 2000);
	closed(80, T0 + 1000);
	closed(81, T0 + 2000);
	closed(82, T0 + 3000);
	closed(90, T0 + 1000);
	closed(91, T0 + 2000);
	closed(92, T0 + 3000);
	closed(100, T0 + 1000);
	closed(101, T0 + 2000);
	closed(102, T0 + 3000);
	closed(110, T0 + 500);
	closed(111, T0 + 1000);
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	expect(
		await select(
			"SELECT incident, fix, replaces_repository, replaces, found, reviewer, severity FROM v_breakages ORDER BY incident",
		),
	).toEqual(
		[
			{ incident: "inc-a", fix: 31, replaces_repository: null, replaces: null },
			{ incident: "inc-b", fix: 41, replaces_repository: "kixel-ai/quest", replaces: 6 },
			{ incident: "inc-c", fix: 51, replaces_repository: "kixel-ai/quest", replaces: 7 },
			{ incident: "inc-d", fix: 62, replaces_repository: null, replaces: null },
			{ incident: "inc-e", fix: 70, replaces_repository: null, replaces: null },
			{ incident: "inc-f", fix: 81, replaces_repository: "kixel-ai/quest", replaces: 11 },
			{
				incident: "inc-g",
				fix: 92,
				replaces_repository: null,
				replaces: null,
				found: "reviewer",
				reviewer: "Pullfrog",
				severity: "high",
			},
			{
				incident: "inc-h",
				fix: 101,
				replaces_repository: null,
				replaces: null,
				found: null,
				reviewer: null,
				severity: "low",
			},
			{
				incident: "inc-i",
				fix: 111,
				replaces_repository: null,
				replaces: null,
				found: null,
				reviewer: null,
				severity: "low",
			},
		].map((row) => ({ found: "check", reviewer: null, severity: null, ...row })),
	);
});

test("a renamed repository's incident keeps one row, under its latest name", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	objects.set("log/posts/0000000000000000-breakages-00000000.json", {
		kind: "rows",
		at: T0,
		context: { table: "breakages" },
		body: [
			{
				repository_id: QUEST,
				culprit: null,
				fix: null,
				incident: "inc-r",
				found: "canary",
				culprit_record: null,
				at: T0,
				sender: 1,
			},
		],
	});
	const post = (n: number, name: string, body: unknown) =>
		objects.set(`log/posts/${String(1795900000000 + n).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + n,
			context: { sender: 1, repositories: { [name]: QUEST } },
			body: JSON.stringify(body),
		});
	// Closed under the old name, then the repository moves.
	post(1, "moq-dev/quest", {
		records: [],
		breakages: [{ repository: "moq-dev/quest", culprit, fix: 12, incident: "inc-r", found: null, at: iso(T0 + 1) }],
	});
	post(2, "kixel-ai/quest", { records: [record("s1", { routing: null })], breakages: [] });
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	expect(await select("SELECT repository, incident, fix FROM v_breakages")).toEqual([
		{ repository: "kixel-ai/quest", incident: "inc-r", fix: 12 },
	]);
});

test("a later import moves a breakage to its repository's new name, and refuses a name another repository took", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	let stamp = 0;
	const post = (name: string, id: number, breakages: Record<string, unknown>[]) =>
		objects.set(`log/posts/${String(1795900000000 + ++stamp).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + stamp,
			context: { sender: 1, repositories: { [name]: id } },
			body: JSON.stringify({ records: [], breakages }),
		});
	const incident = (repository: string) => ({
		repository,
		culprit,
		fix: 12,
		incident: "inc-m",
		found: "canary",
		at: iso(T0),
	});
	const once = async () => {
		const sink = clickhouseSink(db);
		await imported(memory(objects), sink);
		await sink.flush();
	};
	post("moq-dev/quest", QUEST, [incident("moq-dev/quest")]);
	await once();
	post("kixel-ai/quest", QUEST, []);
	await once();
	expect(await select("SELECT repository, incident FROM v_breakages")).toEqual([
		{ repository: "kixel-ai/quest", incident: "inc-m" },
	]);

	// Another repository takes the new name before the first posts under any other: the log can't tell them apart.
	post("kixel-ai/quest", QUEST + 1, [incident("kixel-ai/quest")]);
	await expect(once()).rejects.toThrow(
		`repository ${QUEST} last went by kixel-ai/quest, which repository ${QUEST + 1} took as late or later`,
	);
});

test("a repository's PR history imports under its ID after another repository takes its last name, and its CI rows are refused", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	objects.set(`log/repository/${QUEST}/${String(1795900000001).padStart(16, "0")}.json`, {
		kind: "closed-pull",
		at: T0 + 1,
		context: { repository: { owner: "kixel-ai", name: "quest" }, own: [], landed: null },
		body: { pull: pull(50, true, { merged_at: iso(T0 + 1000) }), reviews: [], events: [], files: [] },
	});
	// The log never says where the first repository moved; its PRs key by ID, so they need no name of their own.
	objects.set(`log/posts/${String(1795900000002).padStart(16, "0")}.json`, {
		kind: "records",
		at: T0 + 2,
		context: { sender: 1, repositories: { "kixel-ai/quest": QUEST + 1 } },
		body: JSON.stringify({ records: [], breakages: [] }),
	});
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	expect(await select("SELECT repository_id, number FROM pulls FINAL")).toEqual([
		{ repository_id: QUEST, number: 50 },
	]);

	// Its CI rows key by name, so they would merge with the new holder's: the import refuses them.
	objects.set(`log/repository/${QUEST}/${String(1795900000003).padStart(16, "0")}.json`, {
		kind: "run",
		at: T0 + 1,
		context: { linked: [], defaultBranch: "main" },
		body: { run: run(40, 1, { repository: { full_name: "kixel-ai/quest" } }), jobs: [] },
	});
	await expect(imported(memory(objects), clickhouseSink(db))).rejects.toThrow(
		`repository ${QUEST} last went by kixel-ai/quest, which repository ${QUEST + 1} took as late or later`,
	);
});

test("a replayed PR merged into another base keeps its claim branch held, as a live one does", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	const closed = (number: number, ref: string, base: Record<string, unknown>) => {
		const head = { ref, sha: sha(number), repo: { full_name: "kixel-ai/quest" } };
		objects.set(`log/repository/${QUEST}/${String(1795900000000 + number).padStart(16, "0")}.json`, {
			kind: "closed-pull",
			at: T0 + number,
			context: { repository: { owner: "kixel-ai", name: "quest" }, own: [], landed: null },
			body: { pull: pull(number, true, { head, base }), reviews: [], events: [], files: [] },
		});
	};
	closed(50, "quest/m0/backport", { ref: "release", repo: { default_branch: "main" } });
	closed(51, "quest/m0/fix", { ref: "main", repo: { default_branch: "main" } });
	closed(53, "retire/quest/m0/backport", { ref: "main", repo: { default_branch: "main" } });
	objects.set(`log/posts/${String(1795900000001).padStart(16, "0")}.json`, {
		kind: "records",
		at: T0 + 1,
		context: { sender: 1, repositories: { "kixel-ai/quest": QUEST } },
		body: JSON.stringify({ records: [], breakages: [] }),
	});
	const sink = clickhouseSink(db);
	await imported(memory(objects), sink);
	await sink.flush();
	await insert(
		db,
		"claim_branches",
		(
			[
				[50, "quest/m0/backport"],
				[51, "quest/m0/fix"],
			] as const
		).map(([number, head_ref]) => ({
			repository: "kixel-ai/quest",
			repository_id: QUEST,
			head_ref,
			head_sha: sha(number),
			deleted: false,
			version: 1,
			delivery: "push",
		})),
	);
	expect(await select("SELECT number, default_branch, quest FROM pulls FINAL ORDER BY number")).toEqual([
		{ number: 50, default_branch: "main", quest: "quest/m0/backport.md" },
		{ number: 51, default_branch: "main", quest: "quest/m0/fix.md" },
		{ number: 53, default_branch: "main", quest: "quest/m0/backport.md" },
	]);
	expect(await select(`SELECT quest, claim_url FROM v_claims WHERE repository_id = ${QUEST}`)).toEqual([
		{ quest: "quest/m0/backport.md", claim_url: "quest/m0/backport" },
	]);
});

test("CI rows are refused under a name a later repository's log shows another repository took", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	objects.set(`log/posts/${String(1795900000001).padStart(16, "0")}.json`, {
		kind: "records",
		at: T0 + 1,
		context: { sender: 1, repositories: { "kixel-ai/quest": QUEST } },
		body: JSON.stringify({ records: [], breakages: [] }),
	});
	objects.set(`log/repository/${QUEST}/${String(1795900000002).padStart(16, "0")}.json`, {
		kind: "run",
		at: T0 + 2,
		context: { linked: [], defaultBranch: "main" },
		body: { run: run(40, 1, { repository: { full_name: "kixel-ai/quest" } }), jobs: [] },
	});
	// Only the next repository's log, replayed after the first's, shows it took the name.
	objects.set(`log/repository/${QUEST + 1}/${String(1795900000003).padStart(16, "0")}.json`, {
		kind: "closed-pull",
		at: T0 + 3,
		context: { repository: { owner: "kixel-ai", name: "quest" }, own: [], landed: null },
		body: { pull: pull(51, true, { merged_at: iso(T0 + 1000) }), reviews: [], events: [], files: [] },
	});
	await expect(imported(memory(objects), clickhouseSink(db))).rejects.toThrow(
		`repository ${QUEST} last went by kixel-ai/quest, which repository ${QUEST + 1} took as late or later`,
	);
	expect(await select("SELECT count() AS runs FROM ci_runs")).toEqual([{ runs: 0 }]);
});

test("a key the Worker writes while a pass runs waits for the next pass", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	objects.set(`log/posts/${String(1795900000001).padStart(16, "0")}.json`, {
		kind: "records",
		at: T0 + 1,
		context: { sender: 1, repositories: { "kixel-ai/quest": QUEST } },
		body: JSON.stringify({ records: [], breakages: [] }),
	});
	const closed = (id: number, name: string, number: number, at: number) =>
		objects.set(`log/repository/${id}/${String(at).padStart(16, "0")}.json`, {
			kind: "closed-pull",
			at,
			context: { repository: { owner: "kixel-ai", name }, own: [], landed: null },
			body: { pull: pull(number, true, { merged_at: iso(T0 + 1000) }), reviews: [], events: [], files: [] },
		});
	closed(QUEST, "quest", 50, 1795900000002);
	// A repository's first archived PR lands once the pass has listed the repository logs.
	const source = memory(objects);
	const racing: Source = {
		async *keys(prefix) {
			yield* source.keys(prefix);
			if (prefix === "log/repository/") closed(QUEST + 2, "fresh", 60, 1795900000003);
		},
		read: source.read,
	};
	const sink = clickhouseSink(db);
	await imported(racing, sink);
	await sink.flush();
	expect(await select("SELECT repository_id, number FROM pulls FINAL ORDER BY repository_id")).toEqual([
		{ repository_id: QUEST, number: 50 },
	]);

	const next = clickhouseSink(db);
	await imported(memory(objects), next);
	await next.flush();
	expect(await select("SELECT repository_id, number FROM pulls FINAL ORDER BY repository_id")).toEqual([
		{ repository_id: QUEST, number: 50 },
		{ repository_id: QUEST + 2, number: 60 },
	]);
});

test("a failed or empty pass keeps the breakages an earlier one imported, and a tied name is refused", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	const post = (n: number, name: string, id: number, breakages: Record<string, unknown>[]) =>
		objects.set(`log/posts/${String(1795900000000 + n).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + n,
			context: { sender: 1, repositories: { [name]: id } },
			body: JSON.stringify({ records: [], breakages }),
		});
	const incident = (repository: string, name: string) => ({
		repository,
		culprit,
		fix: 12,
		incident: name,
		found: "canary",
		at: iso(T0),
	});
	const once = async () => {
		const sink = clickhouseSink(db);
		await imported(memory(objects), sink);
		await sink.flush();
	};
	const incidents = async () =>
		(await select("SELECT incident FROM v_breakages ORDER BY incident")).map((r) => r.incident);
	post(1, "kixel-ai/quest", QUEST, [incident("kixel-ai/quest", "it's-1")]);
	await once();
	expect(await incidents()).toEqual(["it's-1"]);

	// A repository log that fails to read stops the pass before it touches breakages.
	objects.set(`log/repository/${QUEST}/0001795900000009.json`, {
		kind: "mystery",
		at: T0 + 9,
		context: null,
		body: {},
	});
	post(2, "kixel-ai/quest", QUEST, [incident("kixel-ai/quest", "inc-2")]);
	await expect(once()).rejects.toThrow("mystery");
	expect(await incidents()).toEqual(["it's-1"]);
	objects.delete(`log/repository/${QUEST}/0001795900000009.json`);

	// A missing mirror or an empty posts log is refused rather than read as having no breakages.
	const noop = { insert: async () => {}, remove: async () => {}, newest: async () => null };
	await expect(imported(dirSource(".tmp/no-such-mirror"), noop)).rejects.toThrow("ENOENT");
	await expect(imported(memory(new Map()), noop)).rejects.toThrow("the posts log is empty");
	expect(await incidents()).toEqual(["it's-1"]);

	// Two repositories naming one slug at the same moment can't be told apart.
	const tied = (n: number, id: number) =>
		objects.set(`log/posts/${String(1795900000000 + n).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + 3,
			context: { sender: 1, repositories: { "kixel-ai/quest": id } },
			body: JSON.stringify({ records: [], breakages: [] }),
		});
	tied(3, QUEST);
	tied(4, QUEST + 1);
	await expect(once()).rejects.toThrow("took as late or later");

	// A successful pass deletes only the imported rows outside its merged set.
	objects.delete(`log/posts/${String(1795900000004).padStart(16, "0")}.json`);
	await once();
	expect(await incidents()).toEqual(["inc-2", "it's-1"]);
});

test("a later pass replaces an earlier one's row at a key the slug's next owner reuses", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	const post = (n: number, name: string, id: number, found: string | null) =>
		objects.set(`log/posts/${String(1795900000000 + n).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + n,
			context: { sender: 1, repositories: { [name]: id } },
			body: JSON.stringify({
				records: [],
				breakages:
					found === null ? [] : [{ repository: name, culprit, fix: 12, incident: null, found, at: iso(T0) }],
			}),
		});
	const once = async () => {
		const sink = clickhouseSink(db);
		await imported(memory(objects), sink);
		await sink.flush();
	};
	// The old owner's report comes later in the log than the new owner's will, so it has the higher log version.
	post(5, "kixel-ai/quest", QUEST, "check");
	await once();
	post(2, "kixel-ai/quest", QUEST + 1, "canary");
	post(6, "kixel-ai/old", QUEST, null);
	await once();
	// The log saw the old owner with the slug last, so the slug still redirects there and the other shows marked.
	expect(await select("SELECT repository, found FROM v_breakages ORDER BY repository")).toEqual([
		{ repository: "kixel-ai/old", found: "check" },
		{ repository: `kixel-ai/quest (id ${QUEST + 1})`, found: "canary" },
	]);
});

test("a pass after the clock stepped back still replaces the last pass's breakages", async () => {
	await select("TRUNCATE ALL TABLES FROM quest");
	const objects = new Map<string, Entry>();
	const post = (n: number, breakage: Record<string, unknown>) =>
		objects.set(`log/posts/${String(1795900000000 + n).padStart(16, "0")}.json`, {
			kind: "records",
			at: T0 + n,
			context: { sender: 1, repositories: { "kixel-ai/quest": QUEST } },
			body: JSON.stringify({ records: [], breakages: [breakage] }),
		});
	const once = async (now: number) => {
		const sink = clickhouseSink(db);
		await backfill(memory(objects), sink, now);
		await sink.flush();
	};
	post(1, { repository: "kixel-ai/quest", culprit, fix: 12, incident: null, found: "check", at: iso(T0) });
	await once(Date.UTC(2026, 11, 2));
	post(2, { repository: "kixel-ai/quest", culprit, fix: 12, incident: "inc-c", found: "canary", at: iso(T0) });
	await once(Date.UTC(2026, 11, 1));
	expect(await select("SELECT incident, found FROM v_breakages")).toEqual([{ incident: "inc-c", found: "canary" }]);
});
