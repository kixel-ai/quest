import type { parse } from "../../src/endpoints/ci";
import { bodies, type Canonical, iso, MINUTE, NOW, REPOSITORY, sha } from "./shared";

type Body = ReturnType<typeof parse>;

/** A job posting reports alone, also used for missing-data coverage. */
export const legacyCi = {
	run: {
		repository: REPOSITORY,
		runId: 1,
		attempt: 1,
		workflow: "ci",
		job: "test",
		event: "push",
		branch: "main",
		commit: sha(1),
		number: 7,
		status: "success",
		startedAt: iso(NOW - 10 * MINUTE),
		endedAt: iso(NOW - MINUTE),
	},
	benchmarks: [{ benchmark: "b", measure: "m", unit: "ns", value: 1.5, lower: 1, upper: 2 }],
} satisfies Body;

export const canonical = [
	{
		...legacyCi,
		run: {
			...legacyCi.run,
			cpuMs: 1.5,
			peakMemoryBytes: 100,
			ioReadBytes: 3,
			ioWriteBytes: 4,
			psiCpuMs: 5,
			psiMemoryMs: 6,
			psiIoMs: 7,
			nixBuiltPaths: 0,
			nixSubstitutedPaths: 1,
			nixDownloadedBytes: 50,
		},
		stages: [{ name: "build", status: "success", wallMs: 10, cpuMs: 1.5, peakMemoryBytes: 100, nixBuiltPaths: 0 }],
	},
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, {
	"stages.status": { cancelled: null, failure: null, skipped: null, success: null },
	"run.status": { cancelled: null, failure: null, skipped: null, success: null },
});
