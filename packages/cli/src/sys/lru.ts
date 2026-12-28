// A least-recently-used map for values a long-lived process must not keep forever.

/** Values by key, holding at most `limit` in total weight as `weigh` counts it. */
export class Lru<K, V> {
	readonly #entries = new Map<K, { value: V; weight: number }>();
	#weight = 0;

	constructor(
		readonly limit: number,
		private readonly weigh: (value: V) => number,
	) {}

	/** What the values it holds weigh together. */
	get weight(): number {
		return this.#weight;
	}

	get(key: K): V | undefined {
		const entry = this.#entries.get(key);
		if (entry === undefined) return undefined;
		// A map iterates in insertion order, so the first key is always the least recently used.
		this.#entries.delete(key);
		this.#entries.set(key, entry);
		return entry.value;
	}

	/** Keep `value`, dropping the least recently used to fit; one over the whole limit is not kept. */
	set(key: K, value: V): void {
		this.#drop(key);
		const weight = this.weigh(value);
		if (weight > this.limit) return;
		this.#entries.set(key, { value, weight });
		this.#weight += weight;
		for (const oldest of this.#entries.keys()) {
			if (this.#weight <= this.limit) break;
			this.#drop(oldest);
		}
	}

	#drop(key: K): void {
		const entry = this.#entries.get(key);
		if (entry === undefined) return;
		this.#entries.delete(key);
		this.#weight -= entry.weight;
	}
}
