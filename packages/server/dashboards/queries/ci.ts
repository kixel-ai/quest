import { type Query, REPO, WINDOW } from "./shared";

const jobTrend = (fields: string) => `SELECT hour, repository, workflow, job, ${fields}
	FROM ui_ci_trend WHERE ${WINDOW} AND ${REPO} ORDER BY hour, repository, workflow, job`;
const REGRESSION_NOTE =
	"Runs, failures, resources and Nix counts cover every attempt; wall times cover successful attempts only. Regressions count attempts, including failed and cancelled ones, whose wall or CPU time exceeded twice the median of the preceding week's successes, or that built Nix paths locally after a median of zero, once at least three prior successes report that metric.";

export const ci = {
	ciRuns: {
		title: "CI and merge queue jobs",
		description: REGRESSION_NOTE,
		sql: `SELECT repository, workflow, job, regressions, runs, failures, mean_wall_ms, p50_wall_ms, p95_wall_ms, max_wall_ms
			FROM ui_ci_runs WHERE ${WINDOW} AND ${REPO} ORDER BY regressions DESC, p95_wall_ms DESC, repository, workflow, job`,
	},
	ciResources: {
		title: "Job-scope resources and Nix builds",
		description:
			"CPU and peak RAM cover the wrapped commands. Only an older quest measured disk I/O and pressure stalls. Nix counts also include work by the daemon. Blank cells mean the metric was not reported. " +
			REGRESSION_NOTE,
		sql: `SELECT repository, workflow, job, regressions, cpu_hours, peak_memory_bytes, nix_built_paths, nix_substituted_paths,
			nix_downloaded_bytes, io_read_bytes, io_write_bytes, psi_cpu_ms, psi_memory_ms, psi_io_ms
			FROM ui_ci_runs WHERE ${WINDOW} AND ${REPO} ORDER BY regressions DESC, nix_built_paths DESC, repository, workflow, job`,
	},
	ciStages: {
		title: "CI stages",
		description: `Each stage is compared with the same stage of that job. ${REGRESSION_NOTE}`,
		sql: `SELECT repository, workflow, job, stage, regressions, runs, failures, mean_wall_ms, p50_wall_ms, p95_wall_ms,
			max_wall_ms, cpu_hours, peak_memory_bytes, nix_built_paths
			FROM ui_ci_stages WHERE ${WINDOW} AND ${REPO} ORDER BY regressions DESC, repository, workflow, job, p95_wall_ms DESC, stage`,
	},
	ciWallTrend: {
		title: "Job wall time",
		description: "Successful attempts only.",
		sql: jobTrend("p50_wall_ms, p95_wall_ms, max_wall_ms"),
	},
	ciResourceTrend: {
		title: "Job-scope CPU hours and peak RAM",
		sql: jobTrend("cpu_hours, peak_memory_bytes"),
	},
	ciNixTrend: {
		title: "Nix paths built locally and substituted",
		sql: jobTrend("nix_built_paths, nix_substituted_paths"),
	},
	benchmarks: {
		title: "Benchmark changes",
		description:
			"One- and seven-day windows show each run and its change from the previous sample. The 30-day window shows each day's median and its range.",
		sql: `SELECT repository, branch, job, benchmark, measure, unit, at, value, minimum, maximum, change_pct
			FROM ui_benchmarks WHERE ${WINDOW} AND ${REPO}
			ORDER BY at DESC, repository, branch, job, benchmark, measure, unit, run_id, attempt`,
	},
	benchmarkTrend: {
		title: "Benchmark trend",
		description: "Each series' runs, averaged where runs share a time, or its daily median over 30 days.",
		sql: `SELECT at, repository, branch, job, benchmark, measure, unit, avg(value) AS value
			FROM ui_benchmarks WHERE ${WINDOW} AND ${REPO}
			GROUP BY at, repository, branch, job, benchmark, measure, unit
			ORDER BY at, repository, branch, job, benchmark, measure, unit`,
	},
} satisfies Record<string, Query>;
