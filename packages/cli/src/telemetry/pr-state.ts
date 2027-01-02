// The client of `POST /ingest/pr-state`: what Kixel Quest knows of PRs' holds, writers, and reviews.

import {
	PR_STATE,
	PR_STATE_REFS,
	PR_STATE_REPOSITORIES,
	type PrStateRequest,
	type PrStateResponse,
	type PullProgress,
	type PullRef,
	type PullWriterState,
	parsePrStateResponse,
} from "@kixel-ai/quest-protocol/pr-state";
import { ingestTarget, requireIngest } from "./tokens";
import { INGEST_URL } from "./variables";

const TIMEOUT = 30_000;

/** What a lookup needs from its host. */
export interface PrStateDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
}

/**
 * The server was unreachable, unavailable, or hidden by a proxy's page, throttled the request, or refused this token on a
 * named PR.
 */
class PrStateUnavailableError extends Error {}

/**
 * Ask Kixel Quest about up to `PR_STATE_REFS` holds and PRs in one round trip. It refuses the whole request when the
 * ingest token's holder cannot push to one of the repositories.
 */
export async function prState(request: PrStateRequest, deps: PrStateDependencies): Promise<PrStateResponse> {
	const { url, token } = requireIngest(deps.env);
	const endpoint = url + PR_STATE.path;
	const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
	const unavailable = (error: unknown): never => {
		throw new PrStateUnavailableError(`${endpoint} failed: ${describe(error)}`);
	};
	const response = await deps
		.fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(request),
			// Keep the token on this origin and report a redirect's HTTP status.
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT),
		})
		.catch(unavailable);
	const text = await response.text().catch(unavailable);
	if (response.ok) {
		let answer: unknown;
		try {
			answer = JSON.parse(text);
		} catch {
			// A proxy's sign-in or error page, which says nothing of the server behind it.
			throw new PrStateUnavailableError(
				`${endpoint} answered HTTP ${response.status} without JSON: ${text.trim().slice(0, 500)}`,
			);
		}
		return parsePrStateResponse(answer, request);
	}
	const message = `${endpoint} answered HTTP ${response.status}: ${text.trim().slice(0, 500)}`;
	if (response.status === 403 || response.status === 429 || response.status >= 500)
		throw new PrStateUnavailableError(message);
	throw new Error(message);
}

/** What Kixel Quest knows of one PR. */
export interface PullState {
	writers: PullWriterState;
	progress: PullProgress;
}

/** Split `pulls`, in order, into lists one request may each hold. */
function batched(pulls: readonly PullRef[]): PullRef[][] {
	const batches: PullRef[][] = [];
	let batch: PullRef[] = [];
	let repositories = new Set<number>();
	for (const pull of pulls) {
		const crowded = repositories.size === PR_STATE_REPOSITORIES && !repositories.has(pull.repositoryId);
		if (batch.length === 0 || batch.length === PR_STATE_REFS || crowded) {
			batch = [];
			batches.push(batch);
			repositories = new Set();
		}
		batch.push(pull);
		repositories.add(pull.repositoryId);
	}
	return batches;
}

/**
 * Read each of `pulls` in order, null for all in a batch that cannot be read, which it warns of, and for every one
 * without an ingest token. No failure stops the caller, whose plan only tunes by the answer.
 */
export async function pullStates(
	pulls: readonly PullRef[],
	deps: PrStateDependencies & { warn: (line: string) => void },
): Promise<(PullState | null)[]> {
	const read = await Promise.all(
		batched(pulls).map(async (batch): Promise<(PullState | null)[]> => {
			try {
				if (ingestTarget(deps.env) === null) return batch.map(() => null);
				const { writers, progress } = await prState({ pulls: batch }, deps);
				return batch.map((_, i) => ({ writers: writers[i]!, progress: progress[i]! }));
			} catch (error) {
				const why = error instanceof Error ? error.message : String(error);
				deps.warn(
					`cannot read PR records: ${why}. Iterates and host checks proceed without review findings, prior review levels, or writer A/B arms.`,
				);
				return batch.map(() => null);
			}
		}),
	);
	return read.flat();
}

/**
 * The review progress Kixel Quest records on `pull`. A review goes on without an answer, warning that other hosts' work
 * may be missing unless this host configures no telemetry, but fails on a refused token or a malformed answer.
 */
export async function reviewedPull(
	{ repositoryId, number }: PullRef,
	deps: PrStateDependencies & { warn: (line: string) => void },
): Promise<PullProgress | null> {
	const missing = (why: string) => {
		deps.warn(`${why}. Using local review history only. Remote review levels and open findings may be missing.`);
		return null;
	};
	if (ingestTarget(deps.env) === null) {
		// Naming only the server means the token is missing; naming nothing means this host never set up telemetry.
		return deps.env[INGEST_URL]?.trim() ? missing("This host has no ingest token for Kixel Quest") : null;
	}
	try {
		return (await prState({ pulls: [{ repositoryId, number }] }, deps)).progress[0]!;
	} catch (error) {
		if (error instanceof PrStateUnavailableError) return missing(error.message);
		throw error;
	}
}
