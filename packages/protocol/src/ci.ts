import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

// A CI post, `POST /ingest/ci`: one job's outcome, measurements and benchmark points.

/** How a run attempt ended. */
export const CI_STATUSES = ["success", "failure", "cancelled", "skipped"] as const;
export type CiStatus = (typeof CI_STATUSES)[number];

/** The most benchmark points one post carries. */
export const CI_BENCHMARK_LIMIT = 10_000;

/** The longest name (workflow, branch, stage, benchmark, ...) a post keeps, in characters. */
export const CI_NAME_LIMIT = 1024;

const name = s.string({ min: 1, max: CI_NAME_LIMIT });

// Times may be fractional, as cgroups count microseconds; byte and path counts stay whole.
const stageMetrics = {
	cpuMs: s.optional(s.count),
	peakMemoryBytes: s.optional(s.whole),
	nixBuiltPaths: s.optional(s.whole),
};
const jobMetrics = {
	...stageMetrics,
	ioReadBytes: s.optional(s.whole),
	ioWriteBytes: s.optional(s.whole),
	psiCpuMs: s.optional(s.count),
	psiMemoryMs: s.optional(s.count),
	psiIoMs: s.optional(s.count),
	nixSubstitutedPaths: s.optional(s.whole),
	nixDownloadedBytes: s.optional(s.whole),
};

const stageFields = { name, status: s.enum(CI_STATUSES), wallMs: s.whole };
const stage = s.object({ ...stageFields, ...stageMetrics });

/** A named stage within a job, with only the resources measured for that stage. */
export type CiStage = Infer<typeof stage>;

const run = s.object({
	/** The repository as lowercase `owner/repo`. */
	repository: s.repository,
	runId: s.whole,
	/** From 1. */
	attempt: s.integer({ min: 1, max: 65535 }),
	workflow: name,
	/**
	 * The job, unique within its run attempt, so jobs of one attempt keep separate rows; `""` for a whole attempt, as
	 * the backfill imports the legacy Worker's.
	 */
	job: s.string({ max: CI_NAME_LIMIT }),
	/** The event that started it, such as `push` or `merge_group`. */
	event: name,
	/** The ref it ran on, less `refs/heads/` for a branch, as an OIDC token's `ref` names it (`refs/pull/7/merge`). */
	branch: name,
	/** The commit it ran on: for a `pull_request` event, GitHub's test merge commit, as the OIDC token's `sha` names it. */
	commit: s.sha,
	/** The PR it ran for, or null. */
	number: s.nullable(s.ordinal),
	status: s.enum(CI_STATUSES),
	/** ISO 8601 UTC. */
	startedAt: s.instant,
	endedAt: s.instant,
	...jobMetrics,
});

/** One job of a run attempt, as GitHub Actions or the merge queue names it. */
export type CiRun = Infer<typeof run>;

const finite = s.number();
const benchmark = s.object({
	benchmark: name,
	measure: name,
	unit: name,
	value: finite,
	lower: s.nullable(finite),
	upper: s.nullable(finite),
});

/** One benchmark sample, as a Bencher-style series point. */
export type CiBenchmark = Infer<typeof benchmark>;

const post = s.object({
	run: s.refine(run, ({ startedAt, endedAt }, at) => s.ordered({ start: startedAt, end: endedAt }, at)),
	/** Still posted by an older sender. */
	tests: s.ignored(),
	// Each benchmark and stage is one row of a table keyed by it, where a second would silently replace the first.
	benchmarks: s.array(benchmark, {
		max: CI_BENCHMARK_LIMIT,
		unique: (b) => JSON.stringify([b.benchmark, b.measure, b.unit]),
	}),
	stages: s.optional(s.array(stage, { unique: (each) => each.name })),
});

/** What a job posts once it ends. */
export type CiUpload = Infer<typeof post>;

const measured = s.array(s.object({ ...stageFields, ...jobMetrics }), { min: 1 });
type JobMetric = keyof typeof jobMetrics;

/** Read a runner's stage table. Only measured fields may contribute to the job, never its identity or outcome. */
export function ciMeasurements(rows: unknown) {
	const totals: Partial<Record<JobMetric, number>> = {};
	const stages = parse(measured, rows, "stage table").map((row) => {
		const kept: CiStage = { name: row.name, status: row.status, wallMs: row.wallMs };
		for (const key of Object.keys(jobMetrics) as JobMetric[]) {
			const value = row[key];
			if (value === undefined) continue;
			const total = totals[key] ?? 0;
			totals[key] = key === "peakMemoryBytes" ? Math.max(total, value) : total + value;
			if (key === "cpuMs" || key === "peakMemoryBytes" || key === "nixBuiltPaths") kept[key] = value;
		}
		return kept;
	});
	return { totals, stages };
}

/** A CI post's body, failing whole on any malformed field or a list past its limit. */
export const parseCi = (value: unknown): CiUpload => parse(post, value, "CI post");
