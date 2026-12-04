import { INGEST, QUEUE_REASON_LIMIT, type QueueEvent } from "@kixel-ai/quest-core/core";
import { ingestTarget } from "./tokens";

/**
 * Report observed transitions without making queue progress depend on the visibility server. `repositoryId` reads the
 * repository's GitHub ID, once, when the first event posts, so landing never waits on it.
 */
export function queueReporter(
	repository: string,
	repositoryId: () => Promise<number>,
	base: string,
	env: NodeJS.ProcessEnv,
	deps: { fetch: typeof fetch; now(): number; warn(line: string): void },
) {
	let target: ReturnType<typeof ingestTarget>;
	try {
		target = ingestTarget(env);
	} catch (error) {
		// Telemetry never stops landing, a misconfigured one included.
		deps.warn(`quest land: not reporting queue events: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
	if (!target) return undefined;
	const { url, token } = target;
	const active = new Map<number, { candidate: string; state: QueueEvent["state"]; since: number }>();
	let refused = false;
	let id: Promise<number> | undefined;
	return (number: number, candidate: string, state: QueueEvent["state"], reason?: string) => {
		if (refused) return;
		const last = active.get(number);
		if (last?.candidate === candidate && last.state === state) return;
		const now = deps.now();
		const event: QueueEvent = {
			repository: repository.toLowerCase(),
			base,
			number,
			candidate,
			state,
			at: new Date(now).toISOString(),
			durationMs: last?.candidate === candidate ? Math.max(0, now - last.since) : null,
			reason: reason?.slice(0, QUEUE_REASON_LIMIT) ?? null,
		};
		// An older candidate's outcome, resolved late, leaves a newer candidate's timing alone.
		if (state !== "landed" && state !== "dropped") active.set(number, { candidate, state, since: now });
		else if (last?.candidate === candidate) active.delete(number);
		void (async () => {
			// A failed read is read again by the next event, rather than failing every post until a restart.
			id ??= repositoryId().catch((error: unknown) => {
				id = undefined;
				throw error;
			});
			const posted = { repositoryId: await id, events: [event] };
			const response = await deps.fetch(url + INGEST.queue.path, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(posted),
			});
			if (response.status === 401) refused = true;
			await response.body?.cancel();
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
		})().catch((error: unknown) => deps.warn(`quest land: posting queue event failed: ${String(error)}`));
	};
}

/** The queue transition sink shared by the native and GitHub queues. */
export type QueueReporter = NonNullable<ReturnType<typeof queueReporter>>;
