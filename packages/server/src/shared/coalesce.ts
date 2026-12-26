// Share repeated ClickHouse reads.

/** Reads shared by key. */
export interface Memo<T> {
	/** The kept result, or the running load's, or that of a new `load`. */
	get(key: string, load: () => Promise<T>): Promise<T>;
	/** As {@link Memo.get}, but replace the kept result, which `get` still answers with until it expires. */
	refresh(key: string, load: () => Promise<T>): Promise<T>;
}

/**
 * Run one load per key at a time and keep its result for `ttl` milliseconds, for the `max` most recently used keys.
 * A failed load, or one whose result `keep` refuses, is shared only by the callers already waiting for it.
 */
export function memo<T>(options: {
	ttl: number;
	max: number;
	keep?: (result: T) => boolean;
	now?: () => number;
}): Memo<T> {
	const { ttl, max, keep = () => true, now = Date.now } = options;
	// Eviction must never let a second load start while the first is running or waiting for a slot.
	const running = new Map<string, Promise<T>>();
	const kept = new Map<string, { result: T; expires: number }>();
	const refresh = (key: string, load: () => Promise<T>) => {
		const current = running.get(key);
		if (current) return current;
		const pending = Promise.resolve().then(async () => {
			let result: T;
			try {
				result = await load();
			} finally {
				running.delete(key);
				kept.delete(key);
			}
			if (keep(result)) {
				kept.set(key, { result, expires: now() + ttl });
				if (kept.size > max) kept.delete(kept.keys().next().value!);
			}
			return result;
		});
		running.set(key, pending);
		return pending;
	};
	return {
		get: async (key, load) => {
			const entry = kept.get(key);
			if (!entry || now() >= entry.expires) return refresh(key, load);
			// Map iteration follows insertion order. Move a hit to the most recently used end.
			kept.delete(key);
			kept.set(key, entry);
			return entry.result;
		},
		refresh,
	};
}
