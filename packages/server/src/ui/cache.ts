// Dashboard reads run on demand. A short-lived cache shares each query's result among the readers who ask for it at
// once or soon after, so a burst of page loads costs ClickHouse one query per panel, and chart pages read one snapshot.

/** One query result and when it was read. */
export interface Snapshot<T> {
	/** Names this snapshot for continuation pages. */
	id: string;
	/** When the query was sent, in Unix milliseconds. */
	observed: number;
	value: T;
}

/** What a read returns: the value and roughly how many bytes it holds. */
export interface Fill<T> {
	value: T;
	bytes: number;
}

interface Entry<T> {
	snapshot: Promise<Snapshot<T>>;
	/** Zero until the read settles. */
	bytes: number;
	expires: number;
}

/** How long a result serves new reads, and the most bytes the cache holds. */
export interface CacheOptions {
	ttl: number;
	bytes: number;
}

/** The dashboard's defaults: a minute's freshness, as the refreshed views had, in a bounded footprint. */
export const CACHE_DEFAULTS: CacheOptions = { ttl: 60_000, bytes: 64 * 1024 * 1024 };

/** A TTL cache that runs each key's read once at a time and shares it with every reader of that key. */
export class Cache<T> {
	readonly #entries = new Map<string, Entry<T>>();
	readonly #options: CacheOptions;
	readonly #now: () => number;
	#bytes = 0;

	constructor(options: CacheOptions = CACHE_DEFAULTS, now = Date.now) {
		this.#options = options;
		this.#now = now;
	}

	/**
	 * The live snapshot for `key`, reading a new one when none is held. A failed read is shared by its waiting readers
	 * and then forgotten, so the next reader tries again.
	 */
	get(key: string, read: () => Promise<Fill<T>>): Promise<Snapshot<T>> {
		this.#expire();
		const held = this.#entries.get(key);
		if (held) return held.snapshot;
		const observed = this.#now();
		const entry: Entry<T> = {
			bytes: 0,
			expires: Infinity,
			snapshot: read().then(
				({ value, bytes }) => {
					// A clear while the read ran drops it, so it serves only its own waiting readers.
					if (this.#entries.get(key) === entry) {
						entry.bytes = bytes + key.length;
						entry.expires = this.#now() + this.#options.ttl;
						this.#bytes += entry.bytes;
						this.#evict(key);
					}
					return { id: crypto.randomUUID(), observed, value };
				},
				(error: unknown) => {
					if (this.#entries.get(key) === entry) this.#entries.delete(key);
					throw error;
				},
			),
		};
		this.#entries.set(key, entry);
		return entry.snapshot;
	}

	/**
	 * The settled snapshot `id` for `key`, if the cache still holds it. Finding it keeps it another TTL, so a reader who
	 * started paging an old snapshot can finish.
	 */
	async find(key: string, id: string): Promise<Snapshot<T> | undefined> {
		this.#expire();
		const entry = this.#entries.get(key);
		if (!entry || entry.expires === Infinity) return undefined;
		const snapshot = await entry.snapshot;
		if (snapshot.id !== id) return undefined;
		entry.expires = Math.max(entry.expires, this.#now() + this.#options.ttl);
		return snapshot;
	}

	/** Forget every result, so the next read of each key queries again. */
	clear(): void {
		this.#entries.clear();
		this.#bytes = 0;
	}

	#expire(): void {
		const now = this.#now();
		for (const [key, entry] of this.#entries)
			if (entry.expires <= now) {
				this.#entries.delete(key);
				this.#bytes -= entry.bytes;
			}
	}

	/** Drop the oldest settled results until the cache fits, keeping `kept` even when it alone does not. */
	#evict(kept: string): void {
		for (const [key, entry] of this.#entries) {
			if (this.#bytes <= this.#options.bytes) return;
			if (key === kept || entry.expires === Infinity) continue;
			this.#entries.delete(key);
			this.#bytes -= entry.bytes;
		}
	}
}
