// In-memory bounds on work a caller can ask for.

export class PoolFull extends Error {}

/** Run at most `limit` jobs, queueing one more wave by default. Cancellation only withdraws work before it starts. */
export function pool(limit: number, maxWaiting = limit) {
	if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxWaiting) || maxWaiting < 0)
		throw new RangeError("expected a positive pool size and a nonnegative queue size");
	let free = limit;
	const waiting = new Set<() => void>();
	return async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		signal?.throwIfAborted();
		if (free > 0) free--;
		else {
			if (waiting.size >= maxWaiting) throw new PoolFull("work queue full");
			await new Promise<void>((resolve, reject) => {
				const next = () => {
					waiting.delete(next);
					signal?.removeEventListener("abort", abort);
					resolve();
				};
				const abort = () => {
					waiting.delete(next);
					reject(signal?.reason);
				};
				waiting.add(next);
				signal?.addEventListener("abort", abort, { once: true });
			});
		}
		try {
			// The caller can abort between handoff and resuming this job.
			signal?.throwIfAborted();
			return await work();
		} finally {
			// Hand the slot straight on, so a call made meanwhile cannot take it first.
			const next = waiting.values().next().value;
			if (next) next();
			else free++;
		}
	};
}

/** Whether `key` may perform a batch at `now` (epoch ms), charging the whole batch if so. */
export type Limiter = (key: string, now: number, amount?: number) => boolean;

/**
 * Allow each key `burst` acts at once and `burst` more a minute. It remembers the `keys` most recently seen, so a
 * stream of new ones costs bounded memory. A batch must fit in the burst so callers cannot reserve more work
 * than the route's minute budget.
 */
export function limiter(burst: number, keys = 10_000): Limiter {
	const buckets = new Map<string, { tokens: number; at: number }>();
	return (key, now, amount = 1) => {
		if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError("expected a positive batch size");
		const held = buckets.get(key);
		const tokens = held ? Math.min(burst, held.tokens + (Math.max(0, now - held.at) * burst) / 60_000) : burst;
		buckets.delete(key);
		if (buckets.size >= keys) buckets.delete(buckets.keys().next().value!);
		const allowed = tokens >= amount;
		buckets.set(key, { tokens: allowed ? tokens - amount : tokens, at: now });
		return allowed;
	};
}
