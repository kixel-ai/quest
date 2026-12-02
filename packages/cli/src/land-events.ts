import { INGEST, QUEUE_REASON_LIMIT, type QueueEvent } from "@kixel-ai/quest-core/core";
import { ingestTarget } from "./tokens";

/** Report observed transitions without making queue progress depend on the visibility server. */
export function queueReporter(
	repository: string,
	base: string,
	env: NodeJS.ProcessEnv,
	deps: { fetch: typeof fetch; now(): number; warn(line: string): void },
) {
	const target = ingestTarget(env);
	if (!target) return undefined;
	const active = new Map<number, { candidate: string; state: QueueEvent["state"]; since: number }>();
	let refused = false;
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
		if (state === "landed" || state === "dropped") active.delete(number);
		else active.set(number, { candidate, state, since: now });
		void (async () => {
			const response = await deps.fetch(target.url + INGEST.queue.path, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
				headers: { authorization: `Bearer ${target.token}`, "content-type": "application/json" },
				body: JSON.stringify({ events: [event] }),
			});
			if (response.status === 401) refused = true;
			await response.body?.cancel();
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
		})().catch((error: unknown) => deps.warn(`quest land: posting queue event failed: ${String(error)}`));
	};
}

/** The queue transition sink shared by the native and GitHub queues. */
export type QueueReporter = NonNullable<ReturnType<typeof queueReporter>>;
