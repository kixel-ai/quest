import { hostScope, parseHostSnapshot } from "@kixel-ai/quest-protocol/host";
import { Snapshot } from "@moq/json";
import { Connection, Origin, Path } from "@moq/net";

type Source = [
	kind: string,
	id: string,
	status: string,
	observedAt: number | null,
	epoch: string,
	state: string | null,
	metrics: Record<string, number>,
];
interface Frame {
	host: string;
	started_at: number;
	incarnation: string;
	sample: number;
	captured_at: number;
	cadence_ms: number;
	sources: Source[];
}

/** Normalize the wire snapshot to the same projection as recorded samples. */
export function decode(host: string, value: unknown, interval: number): Frame {
	const frame = parseHostSnapshot(value, hostScope(host));
	return {
		host,
		started_at: frame.startedAt,
		incarnation: frame.incarnation,
		sample: frame.sample,
		captured_at: frame.capturedAt,
		cadence_ms: interval,
		sources: frame.sources.map(({ kind, id, status, observation }) => {
			const r = observation?.reading;
			const metrics: Record<string, number> = {};
			for (const [name, v] of Object.entries(r ?? {})) if (typeof v === "number") metrics[name] = v;
			return [
				kind,
				id,
				status,
				observation?.observedAt ?? null,
				r && "epoch" in r ? r.epoch : "",
				r && "state" in r ? r.state : null,
				metrics,
			];
		}),
	};
}

function compare(a: Frame, b: Frame) {
	return (
		a.started_at - b.started_at ||
		(a.incarnation === b.incarnation ? a.sample - b.sample : a.incarnation > b.incarnation ? 1 : -1)
	);
}
const gib = 2 ** 30;
function cpu(source: Source, previous?: Source) {
	if (
		!previous ||
		source[1] !== previous[1] ||
		source[4] !== previous[4] ||
		!source[3] ||
		!previous[3] ||
		source[3] <= previous[3]
	)
		return;
	const [user, system, idle] = ["userSeconds", "systemSeconds", "idleSeconds"].map(
		(k) => source[6][k] - previous[6][k],
	);
	const total = user + system + idle;
	if (Math.min(user, system, idle) >= 0 && total > 0) return (100 * (user + system)) / total;
}

/** A replay wins a tie with its recorded copy but never rolls back the producer. */
export function mergeFrames(history: Frame[], live: Frame[]) {
	return [...history, ...live].sort(compare).filter((f, i, a) => !a[i + 1] || compare(f, a[i + 1]) !== 0);
}

/** Reconcile recorder and subscriber by producer order. Retained readings never extend freshness. */
export function measurements(history: Frame[], live: Frame[], interval: number, now: number) {
	const frames = mergeFrames(history, live);
	let previous: Source | undefined;
	return frames.map((frame) => {
		const sources = frame.sources;
		const processor = sources.find((s) => s[0] === "cpu");
		const memory = sources.find((s) => s[0] === "memory");
		const disk = sources
			.filter((s) => s[0] === "mount" && s[6].freeBytes != null)
			.sort((a, b) => a[6].freeBytes - b[6].freeBytes)[0];
		const c = processor && cpu(processor, previous);
		if (processor && processor[3] !== previous?.[3]) previous = processor;
		const ram = memory?.[6];
		const m = ram?.totalBytes ? 100 * (1 - ram.availableBytes / ram.totalBytes) : undefined;
		const d = disk && disk[6].freeBytes / gib;
		const f = disk?.[6].totalBytes ? (100 * disk[6].freeBytes) / disk[6].totalBytes : undefined;
		const times = sources.flatMap((s) => (s[2] !== "ok" || s[3] === null ? [] : [s[3]]));
		const at = times.length ? Math.min(...times) : null;
		const alerts = sources.flatMap(([kind, id, status, , , state]) =>
			status === "error" || state === "failed" || state === "low" || state === "missing"
				? [`${kind} ${id} ${status === "error" ? "error" : state}`]
				: [],
		);
		const stale = at !== null && (now - at > interval * 3 || Math.max(...times) > now + interval);
		const state = stale
			? "Stale"
			: alerts.length
				? "Check failed"
				: !at
					? "Unsupported"
					: !processor?.[3] || !memory?.[3] || !disk || sources.some((s) => s[5] === "unchecked")
						? "Partial"
						: "Live";
		return {
			at,
			state,
			alerts,
			c,
			m,
			d,
			f,
			sources,
			frame,
			observed: { c: processor?.[3], m: memory?.[3], d: disk?.[3] },
		};
	});
}

type Update = (
	host: string,
	status: "Connected" | "Renewing" | "Disconnected" | "Unsupported" | "Missing",
	frame?: Frame,
) => void;

async function read(origin: Origin.Producer, host: string, interval: number, update: Update, signal: AbortSignal) {
	while (!signal.aborted) {
		const request = origin.request(Path.from(hostScope(host)));
		let received = false;
		try {
			const broadcast = await request.broadcast();
			const consumer = new Snapshot.Consumer({ track: broadcast.track("snapshot") });
			try {
				while (!signal.aborted) {
					const frame = await consumer.latest();
					if (!frame || signal.aborted) break;
					let sample: Frame;
					try {
						sample = decode(host, frame.value, interval);
					} catch {
						update(host, "Unsupported");
						received = false;
						break;
					}
					received = true;
					update(host, "Connected", sample);
				}
			} finally {
				consumer.close();
			}
		} catch {
			// A dropped track is independent of the other publications.
		} finally {
			request.close();
		}
		if (signal.aborted) return;
		if (received) update(host, "Disconnected");
		await pause(signal);
	}
}
function pause(signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		const timer = setTimeout(done, 1000);
		signal.addEventListener("abort", done, { once: true });
	});
}

/** One scoped session for the visible fleet. Renew by replacing the entire session. */
export async function subscribe(hosts: string[], interval: number, update: Update, stop: AbortSignal) {
	const query = new URLSearchParams(hosts.map((host): [string, string] => ["host", host]));
	while (!stop.aborted) {
		const cancel = new AbortController();
		const signal = AbortSignal.any([stop, cancel.signal]);
		const origin = new Origin.Producer();
		let renewing = false;
		let session: Connection.Session | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let readers: Promise<void>[] = [];
		signal.addEventListener(
			"abort",
			() => {
				session?.abort();
				origin.close();
			},
			{ once: true },
		);
		try {
			const response = await fetch(`/dashboard/grant?${query}`, { signal, redirect: "error", cache: "no-store" });
			if (!response.ok) throw new Error();
			const { relay, token, expires } = (await response.json()) as {
				relay: string;
				token: string;
				expires: number;
			};
			const remaining = expires - Date.now();
			if (remaining <= 0) throw new Error();
			timer = setTimeout(() => {
				renewing = true;
				for (const host of hosts) update(host, "Renewing");
				cancel.abort();
			}, remaining * 0.95);
			session = await Connection.connect({
				url: new URL(relay),
				tokens: [token],
				versions: ["moq-lite-07"],
				webtransport: { enabled: false },
				consume: origin,
				signal,
			});
			if (signal.aborted) session.abort();
			else {
				for (const host of hosts) update(host, "Missing");
				readers = hosts.map((h) => read(origin, h, interval, update, signal));
				await session.closed;
			}
		} catch {
			// Never expose a transport error or credential.
		} finally {
			clearTimeout(timer);
			cancel.abort();
			await Promise.all(readers);
		}
		if (!stop.aborted && !renewing) {
			for (const host of hosts) update(host, "Disconnected");
			await pause(stop);
		}
	}
}
