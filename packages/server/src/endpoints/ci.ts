import { type CiUpload, parseCi } from "@kixel-ai/quest-protocol/ci";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Ingest, Poster } from "../endpoint";
import { instant, type Rows, u16, u32, u64 } from "../rows";

/** The host a CI post authorized by an OIDC token is attributed to. */
export const ACTIONS_HOST = "github-actions";

export const { path } = INGEST.ci;
export const admission = "push-or-oidc";
export const rateLimit = "ci" as const;

export const parse = (body: unknown) => parseCi(body);

export const ingest: Ingest<Poster> = (body, { poster }) => {
	const upload = parse(body);
	if (poster.kind === "token") return { rows: ci(upload, poster.sender.host), admit: upload };
	const { claims } = poster;
	const { run } = upload;
	// A job posts only its own run attempt, as the token names it, so a token minted in one repository, run, or ref
	// cannot write another's, nor relabel its own as `main`'s.
	const branch = claims.ref.startsWith("refs/heads/") ? claims.ref.slice("refs/heads/".length) : claims.ref;
	if (
		run.repository !== claims.repository ||
		run.runId !== claims.runId ||
		run.attempt !== claims.attempt ||
		run.commit !== claims.sha ||
		run.event !== claims.event ||
		run.branch !== branch
	)
		return `the token is for ${claims.repository} run ${claims.runId} attempt ${claims.attempt} (${claims.event} on ${branch} at ${claims.sha}), not the posted run`;
	return { rows: ci(upload, ACTIONS_HOST), admit: upload };
};

/** A CI post's job, stages, and benchmark points, posted from `host`. */
function ci(upload: CiUpload, host: string): Rows {
	const { run } = upload;
	const key = {
		repository: run.repository,
		run_id: u64(run.runId, "the run's ID"),
		attempt: u16(run.attempt, "the run's attempt"),
		job: run.job,
	};
	const startedAt = instant(run.startedAt, "the run's start");
	const result: Rows = {
		ci_runs: [
			{
				...key,
				workflow: run.workflow,
				event: run.event,
				branch: run.branch,
				commit: run.commit,
				number: run.number === null ? null : u32(run.number, "the run's PR"),
				status: run.status,
				started_at: startedAt,
				ended_at: instant(run.endedAt, "the run's end"),
				cpu_ms: run.cpuMs ?? null,
				peak_memory_bytes: run.peakMemoryBytes ?? null,
				io_read_bytes: run.ioReadBytes ?? null,
				io_write_bytes: run.ioWriteBytes ?? null,
				psi_cpu_ms: run.psiCpuMs ?? null,
				psi_memory_ms: run.psiMemoryMs ?? null,
				psi_io_ms: run.psiIoMs ?? null,
				nix_built_paths: run.nixBuiltPaths ?? null,
				nix_substituted_paths: run.nixSubstitutedPaths ?? null,
				nix_downloaded_bytes: run.nixDownloadedBytes ?? null,
				host,
			},
		],
		benchmarks: upload.benchmarks.map((b) => ({
			...key,
			branch: run.branch,
			commit: run.commit,
			at: startedAt,
			benchmark: b.benchmark,
			measure: b.measure,
			unit: b.unit,
			value: b.value,
			lower: b.lower,
			upper: b.upper,
		})),
	};
	if (upload.stages)
		result.ci_stages = upload.stages.map((s) => ({
			...key,
			workflow: run.workflow,
			started_at: startedAt,
			stage: s.name,
			status: s.status,
			wall_ms: s.wallMs,
			cpu_ms: s.cpuMs ?? null,
			peak_memory_bytes: s.peakMemoryBytes ?? null,
			nix_built_paths: s.nixBuiltPaths ?? null,
		}));
	return result;
}
