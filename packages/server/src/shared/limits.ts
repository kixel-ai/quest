// In-memory bounds on work a caller can ask for.

/** Run work at most `limit` at a time, the rest waiting in the order asked. */
export function pool(limit: number) {
	let free = limit;
	const waiting: (() => void)[] = [];
	return async <T>(work: () => Promise<T>): Promise<T> => {
		if (free > 0) free--;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		try {
			return await work();
		} finally {
			// Hand the slot straight on, so a call made meanwhile cannot take it first.
			const next = waiting.shift();
			if (next) next();
			else free++;
		}
	};
}

/** Whether `key` may act at `now` (epoch ms), counting the act if so. */
export type Limiter = (key: string, now: number) => boolean;

/**
 * Allow each key `burst` acts at once and `burst` more a minute. It remembers the `keys` most recently seen, so a
 * stream of new ones costs bounded memory.
 */
export function limiter(burst: number, keys = 10_000): Limiter {
	const buckets = new Map<string, { tokens: number; at: number }>();
	return (key, now) => {
		const held = buckets.get(key);
		const tokens = held ? Math.min(burst, held.tokens + (Math.max(0, now - held.at) * burst) / 60_000) : burst;
		buckets.delete(key);
		if (buckets.size >= keys) buckets.delete(buckets.keys().next().value!);
		const allowed = tokens >= 1;
		buckets.set(key, { tokens: allowed ? tokens - 1 : tokens, at: now });
		return allowed;
	};
}
