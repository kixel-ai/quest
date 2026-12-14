import { type HostSnapshot, type HostSource, hostScope, parseHostSnapshot } from "@kixel-ai/quest-protocol/host";
import { type Connection, insert } from "./shared/clickhouse";

function sourceRow({ kind, id, status, observation }: HostSource) {
	const reading = observation?.reading;
	const metrics = [];
	for (const [name, value] of Object.entries(reading ?? {})) {
		if (typeof value !== "number") continue;
		const unit = name.endsWith("Seconds")
			? "seconds"
			: name.endsWith("Bytes")
				? "bytes"
				: name === "cores"
					? "cores"
					: "lookups";
		const counter = !!reading && "epoch" in reading && name !== "cores" && name !== "memoryBytes";
		metrics.push({ name, unit, counter, value });
	}
	return {
		kind,
		id,
		status,
		observed_at: observation?.observedAt ?? null,
		epoch: reading && "epoch" in reading ? reading.epoch : "",
		state: reading && "state" in reading ? reading.state : null,
		metrics,
	};
}

function newer(next: HostSnapshot, last: HostSnapshot) {
	if (next.startedAt !== last.startedAt) return next.startedAt > last.startedAt;
	if (next.incarnation !== last.incarnation) return next.incarnation > last.incarnation;
	return next.sample > last.sample;
}

/** One watermark and one replaceable pending snapshot per configured host, plus one active batch. */
export function recorder(db: Connection, hosts: string[], cadence: number) {
	const recorded = new Map<string, { frame: HostSnapshot; signature: string; at: number }>();
	const pending = new Map<string, Record<string, unknown>[]>();
	let writing: Promise<void> | undefined;
	async function drain() {
		while (pending.size) {
			const batch = new Map(pending);
			pending.clear();
			try {
				await insert(
					{ ...db, signal: AbortSignal.timeout(10000) },
					"host_snapshots",
					Array.from(batch.values()).flat(),
				);
			} catch {
				for (const [host, rows] of batch) if (!pending.has(host)) pending.set(host, rows);
				console.warn("Host history insert failed. Retaining latest samples.");
				return;
			}
		}
	}
	function flush() {
		writing ??= drain().finally(() => {
			writing = undefined;
		});
		return writing;
	}
	async function close() {
		await flush();
		if (pending.size) await flush();
		if (pending.size) console.warn(`Host history shutdown left ${pending.size} host snapshots unsaved.`);
	}
	function observe(host: string, value: unknown, at = Date.now()) {
		if (!hosts.includes(host)) throw new Error("unconfigured host");
		const frame = parseHostSnapshot(value, hostScope(host));
		const last = recorded.get(host);
		if (last && !newer(frame, last.frame)) return;
		const rows = frame.sources.map(sourceRow);
		const signature = JSON.stringify(rows.map((r) => [r.kind, r.id, r.status, r.epoch, r.state]));
		const changed =
			!last ||
			last.frame.incarnation !== frame.incarnation ||
			last.frame.startedAt !== frame.startedAt ||
			last.signature !== signature;
		if (!changed && at - last.at < cadence) {
			// Even a skipped frame retires lower sample numbers.
			last.frame = frame;
			return;
		}
		recorded.set(host, { frame, signature, at });
		pending.set(
			host,
			rows.map((row) => ({
				...row,
				host,
				started_at: frame.startedAt,
				incarnation: frame.incarnation,
				sample: frame.sample,
				captured_at: frame.capturedAt,
				received_at: at,
				cadence_ms: cadence,
			})),
		);
		if (changed) void flush();
	}
	return { observe, flush, close };
}
