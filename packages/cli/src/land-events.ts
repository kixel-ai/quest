import {
	INGEST,
	QUEUE_REASON_LIMIT,
	type QueueEvent,
	type QueueSnapshot,
	type QueueUpload,
} from "@kixel-ai/quest-core/core";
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
	const target = ingestTarget(env);
	if (!target) return undefined;
	const { url, token } = target;
	const active = new Map<number, { candidate: string; state: QueueEvent["state"]; since: number }>();
	let refused = false;
	let id: Promise<number> | undefined;
	const post = (body: Omit<QueueUpload, "repositoryId">) => {
		void (async () => {
			// A failed read is read again by the next event, rather than failing every post until a restart.
			id ??= repositoryId().catch((error: unknown) => {
				id = undefined;
				throw error;
			});
			const posted = { repositoryId: await id, ...body };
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
		})().catch((error: unknown) =>
			deps.warn(`quest land: posting queue ${body.snapshot ? "snapshot" : "event"} failed: ${String(error)}`),
		);
	};
	const report = (number: number, candidate: string, state: QueueEvent["state"], reason?: string) => {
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
		post({ events: [event] });
	};
	// Full passes run at least once a minute. A fast active poll only posts changes.
	let last: { at: number; key: string } | undefined;
	const snapshot = (picks: { number: number; enqueuedAt: string; testing: boolean; started?: string }[]) => {
		if (refused) return;
		const now = deps.now();
		const entries = picks.map<QueueSnapshot["entries"][number]>(({ number, enqueuedAt, testing, started }) => {
			// The forge and watcher clocks can disagree. Keep enqueue <= test <= observation.
			const queued = Math.min(now, Date.parse(enqueuedAt));
			const entry = { number, enqueuedAt: new Date(queued).toISOString() };
			if (!testing) return { ...entry, state: "queued" };
			const since = started ? Date.parse(started) : (active.get(number)?.since ?? now);
			return {
				...entry,
				state: "testing",
				testingSince: new Date(Math.max(queued, Math.min(now, since))).toISOString(),
			};
		});
		const key = JSON.stringify(entries);
		if (last && last.key === key && now >= last.at && now - last.at < 60_000) return;
		last = { key, at: now };
		post({
			events: [],
			snapshot: { repository: repository.toLowerCase(), base, at: new Date(now).toISOString(), entries },
		});
	};
	return Object.assign(report, { snapshot });
}

/** The queue transition sink shared by the native and GitHub queues. */
export type QueueReporter = NonNullable<ReturnType<typeof queueReporter>>;
