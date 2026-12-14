import { parser } from "@kixel-ai/quest-protocol/parse";

// A CI post, `POST /ingest/ci`: one job's outcome, measurements, JUnit results and benchmark points.

/** How a run attempt ended. */
export const CI_STATUSES = ["success", "failure", "cancelled", "skipped"] as const;
export type CiStatus = (typeof CI_STATUSES)[number];

/** How a test ended: `flaky` failed, then passed on retry. */
export const TEST_STATUSES = ["passed", "failed", "flaky", "skipped"] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];

/** The most tests one post carries. */
export const CI_TEST_LIMIT = 100_000;

/** The most benchmark points one post carries. */
export const CI_BENCHMARK_LIMIT = 10_000;

/** The longest failure message a test keeps, in characters; the sender truncates. */
export const CI_MESSAGE_LIMIT = 16 * 1024;

/** The longest name (workflow, branch, task, suite, test, benchmark, ...) a post keeps, in characters. */
export const CI_NAME_LIMIT = 1024;

const STAGE_METRICS = ["cpuMs", "peakMemoryBytes", "nixBuiltPaths"] as const;
const JOB_METRICS = [
	...STAGE_METRICS,
	"ioReadBytes",
	"ioWriteBytes",
	"psiCpuMs",
	"psiMemoryMs",
	"psiIoMs",
	"nixSubstitutedPaths",
	"nixDownloadedBytes",
] as const;
// Times may be fractional, as cgroups count microseconds; byte and path counts stay whole.
const TIMES = new Set<string>(["cpuMs", "psiCpuMs", "psiMemoryMs", "psiIoMs"]);

/** A named stage within a job, with only the resources measured for that stage. */
export interface CiStage extends Partial<Record<(typeof STAGE_METRICS)[number], number>> {
	name: string;
	status: CiStatus;
	wallMs: number;
}

/** One job of a run attempt, as GitHub Actions or the merge queue names it. */
export interface CiRun extends Partial<Record<(typeof JOB_METRICS)[number], number>> {
	/** The repository as lowercase `owner/repo`. */
	repository: string;
	runId: number;
	/** From 1. */
	attempt: number;
	workflow: string;
	/**
	 * The job, unique within its run attempt, so jobs of one attempt keep separate rows; `""` for a whole attempt, as
	 * the backfill imports the legacy Worker's.
	 */
	job: string;
	/** The event that started it, such as `push` or `merge_group`. */
	event: string;
	/** The ref it ran on, less `refs/heads/` for a branch, as an OIDC token's `ref` names it (`refs/pull/7/merge`). */
	branch: string;
	/** The commit it ran on: for a `pull_request` event, GitHub's test merge commit, as the OIDC token's `sha` names it. */
	commit: string;
	/** The PR it ran for, or null. */
	number: number | null;
	status: CiStatus;
	/** ISO 8601 UTC. */
	startedAt: string;
	endedAt: string;
}

/** One test's result, as its JUnit report gave it. */
export interface CiTest {
	/** The `quest.toml` task that ran it. */
	task: string;
	/** The package unit (Cargo crate or npm package) it is in, or `""`. */
	crate: string;
	/** Its JUnit `classname` or `testsuite` name, or `""` where the report names none. */
	suite: string;
	test: string;
	status: TestStatus;
	durationMs: number | null;
	/** Its failure's message, or `""`. */
	message: string;
}

/** One benchmark sample, as a Bencher-style series point. */
export interface CiBenchmark {
	benchmark: string;
	measure: string;
	unit: string;
	value: number;
	lower: number | null;
	upper: number | null;
}

/** What a job posts once it ends. */
export interface CiUpload {
	run: CiRun;
	stages?: CiStage[];
	tests: CiTest[];
	benchmarks: CiBenchmark[];
}

const { fail, isObject, text, count, instant, oneOf, exact, pull, repository, sha, whole } = parser("CI post");

const name = (value: unknown, field: string): string => {
	const found = text(value, field);
	return found.length <= CI_NAME_LIMIT ? found : fail(`${field} is longer than ${CI_NAME_LIMIT} characters`);
};

const bounded = (value: unknown, field: string, limit: number): string =>
	typeof value === "string" && value.length <= limit ? value : fail(field);

const finite = (value: unknown, field: string): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fail(field);

function metrics<K extends string>(value: Record<string, unknown>, keys: readonly K[]) {
	const parsed: Partial<Record<K, number>> = {};
	for (const key of keys) if (key in value) parsed[key] = (TIMES.has(key) ? count : whole)(value[key], key);
	return parsed;
}

function stage(value: unknown): CiStage {
	if (!isObject(value)) return fail("a stage");
	exact(value, ["name", "status", "wallMs", ...STAGE_METRICS], "a stage");
	return {
		name: name(value.name, "a stage's name"),
		status: oneOf(value.status, CI_STATUSES, "a stage's status"),
		wallMs: whole(value.wallMs, "a stage's duration"),
		...metrics(value, STAGE_METRICS),
	};
}

/** Read a runner's stage table. Only measured fields may contribute to the job, never its identity or outcome. */
export function ciMeasurements(rows: unknown) {
	if (!Array.isArray(rows) || !rows.length) return fail("empty or missing stage table");
	const totals: Partial<Record<(typeof JOB_METRICS)[number], number>> = {};
	const stages = rows.map((row: unknown) => {
		if (!isObject(row)) return fail("a stage");
		exact(row, ["name", "status", "wallMs", ...JOB_METRICS], "a stage");
		const measured = metrics(row, JOB_METRICS);
		for (const key of JOB_METRICS) {
			const value = measured[key];
			if (value === undefined) continue;
			const total = totals[key] ?? 0;
			totals[key] = key === "peakMemoryBytes" ? Math.max(total, value) : total + value;
		}
		const { name, status, wallMs } = row;
		return stage({ name, status, wallMs, ...metrics(row, STAGE_METRICS) });
	});
	return { totals, stages };
}

function run(value: unknown): CiRun {
	if (!isObject(value)) return fail("the run");
	exact(
		value,
		[
			"repository",
			"runId",
			"attempt",
			"workflow",
			"job",
			"event",
			"branch",
			"commit",
			"number",
			"status",
			"startedAt",
			"endedAt",
			...JOB_METRICS,
		],
		"the run",
	);
	const attempt = whole(value.attempt, "the run's attempt", 65535);
	if (attempt === 0) fail("the run's attempt");
	return {
		repository: repository(value.repository, "the run's repository"),
		runId: whole(value.runId, "the run's ID"),
		attempt,
		workflow: name(value.workflow, "the run's workflow"),
		job: bounded(value.job, "the run's job", CI_NAME_LIMIT),
		event: name(value.event, "the run's event"),
		branch: name(value.branch, "the run's branch"),
		commit: sha(value.commit, "the run's commit"),
		number: value.number === null ? null : pull(value.number, "the run's PR"),
		status: oneOf(value.status, CI_STATUSES, "the run's status"),
		startedAt: instant(value.startedAt, "the run's start"),
		endedAt: instant(value.endedAt, "the run's end"),
		...metrics(value, JOB_METRICS),
	};
}

function test(value: unknown): CiTest {
	if (!isObject(value)) return fail("a test");
	exact(value, ["task", "crate", "suite", "test", "status", "durationMs", "message"], "a test");
	return {
		task: name(value.task, "a test's task"),
		crate: bounded(value.crate, "a test's crate", CI_NAME_LIMIT),
		suite: bounded(value.suite, "a test's suite", CI_NAME_LIMIT),
		test: name(value.test, "a test's name"),
		status: oneOf(value.status, TEST_STATUSES, "a test's status"),
		durationMs: value.durationMs === null ? null : whole(value.durationMs, "a test's duration"),
		message: bounded(value.message, `a test's message of at most ${CI_MESSAGE_LIMIT} characters`, CI_MESSAGE_LIMIT),
	};
}

function benchmark(value: unknown): CiBenchmark {
	if (!isObject(value)) return fail("a benchmark");
	exact(value, ["benchmark", "measure", "unit", "value", "lower", "upper"], "a benchmark");
	return {
		benchmark: name(value.benchmark, "a benchmark's name"),
		measure: name(value.measure, "a benchmark's measure"),
		unit: name(value.unit, "a benchmark's unit"),
		value: finite(value.value, "a benchmark's value"),
		lower: value.lower === null ? null : finite(value.lower, "a benchmark's lower bound"),
		upper: value.upper === null ? null : finite(value.upper, "a benchmark's upper bound"),
	};
}

/** A CI post's body, failing whole on any malformed field or a list past its limit. */
export function parseCi(value: unknown): CiUpload {
	if (!isObject(value)) return fail("not an object");
	exact(value, ["run", "tests", "benchmarks", "stages"], "the post");
	if (!Array.isArray(value.tests)) return fail("the post has no test list");
	if (!Array.isArray(value.benchmarks)) return fail("the post has no benchmark list");
	if (value.tests.length > CI_TEST_LIMIT) fail(`the post holds more than ${CI_TEST_LIMIT} tests`);
	if (value.benchmarks.length > CI_BENCHMARK_LIMIT) fail(`the post holds more than ${CI_BENCHMARK_LIMIT} benchmarks`);
	const parsed = run(value.run);
	if (Date.parse(parsed.endedAt) < Date.parse(parsed.startedAt)) fail("the run ends before it starts");
	const tests = value.tests.map(test);
	const benchmarks = value.benchmarks.map(benchmark);
	// Each is one row of a table keyed by it, where a second would silently replace the first.
	if (new Set(tests.map((t) => JSON.stringify([t.task, t.crate, t.suite, t.test]))).size !== tests.length)
		fail("the post holds a test twice; merge repeats, keeping the worst status");
	if (new Set(benchmarks.map((b) => JSON.stringify([b.benchmark, b.measure, b.unit]))).size !== benchmarks.length)
		fail("the post holds a benchmark measure twice");
	const upload: CiUpload = { run: parsed, tests, benchmarks };
	if ("stages" in value) {
		if (!Array.isArray(value.stages)) return fail("the post's stage list");
		upload.stages = value.stages.map(stage);
		if (new Set(upload.stages.map((s) => s.name)).size !== upload.stages.length)
			fail("the post holds a stage twice");
	}
	return upload;
}
