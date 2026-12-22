import { parser } from "./parse";

const p = parser("host snapshot");

/** Public identifiers are aliases, never paths or raw exporter labels. */
export function hostAlias(value: unknown): string {
	const name = p.text(value, "alias");
	return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) ? name : p.fail("alias");
}

/** Publication relative to the private project's root. */
export function hostScope(host: string): string {
	return `hosts/${hostAlias(host)}`;
}

/** Maximum number of named resources of each kind, including unavailable ones. */
export const resourceLimit = 128;

const fields = {
	cpu: ["cores", "userSeconds", "systemSeconds", "idleSeconds"],
	memory: ["totalBytes", "availableBytes"],
	pressure: ["someSeconds", "fullSeconds"],
	disk: ["readBytes", "writtenBytes"],
	network: ["receivedBytes", "sentBytes"],
	cache: ["lookupHits", "lookupMisses"],
	ci: ["cpuSeconds", "memoryBytes"],
	mount: ["floorBytes", "totalBytes", "freeBytes", "state"],
	service: ["state"],
} as const;
type Kind = keyof typeof fields;
type Values<K extends Kind> = Record<(typeof fields)[K][number], number>;
type Mount = { floorBytes: number } & (
	| { state: "missing" | "unchecked" }
	| { state: "ok" | "low"; totalBytes: number; freeBytes: number }
);

/** Counters are cumulative within epoch. Cores, memory and checks are gauges. */
export type HostReading = {
	[K in Kind]: { kind: K } & (K extends "mount"
		? Mount
		: K extends "service"
			? { state: "failed" | "ok" | "unchecked" }
			: K extends "memory"
				? Values<K>
				: { epoch: string } & (K extends "pressure" ? { someSeconds: number; fullSeconds: number | null } : Values<K>));
}[Kind];

/** Error retains only the last successful observation, if there was one. */
export type HostSource = { kind: Kind; id: string } & (
	| { status: "unavailable"; observation: null }
	| { status: "error"; observation: Observation | null }
	| { status: "ok"; observation: Observation }
);
type Observation = { observedAt: number; reading: HostReading };

/** Version 1 uses Unix milliseconds throughout. Order producers by startedAt, then incarnation. */
export interface HostSnapshot {
	version: 1;
	scope: string;
	startedAt: number;
	incarnation: string;
	sample: number;
	capturedAt: number;
	sources: HostSource[];
}

function checkReading(value: unknown, kind: Kind): void {
	if (!p.isObject(value) || value.kind !== kind) {
		p.fail("reading");
		return;
	}
	const keys: string[] = ["kind", ...fields[kind]];
	if (kind === "service") p.oneOf(value.state, ["ok", "failed", "unchecked"], "state");
	else if (kind === "mount") {
		p.count(value.floorBytes, "floorBytes");
		const state = p.oneOf(value.state, ["ok", "low", "missing", "unchecked"], "state");
		if (state === "ok" || state === "low") {
			p.count(value.totalBytes, "totalBytes");
			p.count(value.freeBytes, "freeBytes");
		} else {
			p.exact(value, ["kind", "state", "floorBytes"], "mount");
			return;
		}
	} else {
		if (kind !== "memory") {
			keys.push("epoch");
			if (!/^[a-zA-Z0-9:._+-]{1,192}$/.test(p.text(value.epoch, "epoch"))) p.fail("epoch");
		}
		for (const key of fields[kind]) {
			if (key === "fullSeconds" && value[key] === null) continue;
			if (key === "cores") p.ordinal(value[key], key);
			else p.count(value[key], key);
		}
	}
	p.exact(value, keys, "reading");
}

/** Decode a complete state, optionally pinned to the broadcast the reader requested. */
export function parseHostSnapshot(value: unknown, expectedScope?: string): HostSnapshot {
	if (!p.isObject(value) || value.version !== 1) return p.fail("version");
	p.exact(value, ["version", "scope", "startedAt", "incarnation", "sample", "capturedAt", "sources"], "snapshot");
	const scope = p.text(value.scope, "scope");
	if (scope !== hostScope(scope.slice("hosts/".length)) || (expectedScope !== undefined && expectedScope !== scope))
		p.fail("scope");
	hostAlias(value.incarnation);
	p.ordinal(value.sample, "sample");
	const started = p.whole(value.startedAt, "startedAt");
	const captured = p.whole(value.capturedAt, "capturedAt", Number.MAX_SAFE_INTEGER, started);
	if (!Array.isArray(value.sources) || value.sources.length > Object.keys(fields).length * resourceLimit)
		return p.fail("sources");
	const seen = new Set<string>();
	const counts = new Map<string, number>();
	for (const source of value.sources) {
		if (!p.isObject(source)) return p.fail("source");
		p.exact(source, ["kind", "id", "status", "observation"], "source");
		const kind = p.oneOf(source.kind, Object.keys(fields) as Kind[], "kind");
		const id = hostAlias(source.id);
		const key = `${kind}:${id}`;
		const count = (counts.get(kind) ?? 0) + 1;
		if (seen.has(key) || count > resourceLimit) p.fail("duplicate or excess source");
		seen.add(key);
		counts.set(kind, count);
		const status = p.oneOf(source.status, ["ok", "error", "unavailable"], "status");
		const o = source.observation;
		if (status !== "ok" && o === null) continue;
		if (status === "unavailable" || !p.isObject(o)) return p.fail("observation");
		p.exact(o, ["observedAt", "reading"], "observation");
		p.whole(o.observedAt, "observedAt", captured, started);
		checkReading(o.reading, kind);
	}
	if (!seen.size) p.fail("sources");
	return value as unknown as HostSnapshot;
}
