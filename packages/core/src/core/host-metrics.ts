import { isCommandName } from "./command";
import { TASK_TIERS, type TaskTier } from "./manifest";
import { parser } from "@kixel-ai/quest-protocol/parse";
import { DIGEST, TASK_PROVENANCES, type TaskProvenance } from "@kixel-ai/quest-protocol/task-cache";
import { isPackageUnitName } from "@kixel-ai/quest-protocol/unit-name";

// An opted-in host's hourly upload to `POST /ingest/host-metrics`: its hardware, its resource rollups, the gate runs
// and agent admission waits it logged, and what caching saved it. Names, counters, and task input digests only: no
// command arguments, paths, or other text that could carry a secret. A digest is a SHA-256 over a unit's inputs, which
// include its keyed variables by value, so it identifies those inputs without revealing them.

const HOUR = 3_600_000;

/** How old any instant in an upload may be, in ms: the sender drops older entries, and the server refuses them. */
export const HOST_METRICS_AGE = 7 * 24 * HOUR;

/** How far the host's clock may run ahead of the server's. */
const SKEW = 5 * 60_000;

/** Bounds on one upload, past any real hour's, so a peer cannot make the server hold an unbounded body. */
export const HOST_METRICS_LIMITS = {
	rollups: 24 * 7,
	gateRuns: 20_000,
	admitWaits: 5_000,
	cacheSavings: 2_000,
	units: 2_000,
	cargoBaselines: 2_000,
	substituters: 32,
	cacheScrapes: 7 * 24 * 2,
	counters: 32,
} as const;

/** The workload groups a host's cgroups roll up into. */
export const WORKLOAD_GROUPS = ["gated", "worktree", "nix", "sender", "agents", "ci", "land", "other"] as const;
export type WorkloadGroup = (typeof WORKLOAD_GROUPS)[number];

/** The groups `config.json`'s `telemetry.cgroupGroups` may name cgroup path prefixes for. */
export const CONFIGURED_GROUPS = ["land", "ci", "agents", "nix"] as const;
export type ConfiguredGroup = (typeof CONFIGURED_GROUPS)[number];

/** Cgroup path prefixes, relative to the cgroup2 mount and starting with `/`, by the group they attribute to. */
export type CgroupPrefixes = Partial<Record<ConfiguredGroup, string[]>>;

const USER_BACKGROUND = /^\/user\.slice\/user-\d+\.slice\/user@\d+\.service\/background\.slice$/;

/**
 * The group a cgroup v2 path (relative to the mount, such as `/system.slice/nix-daemon.service`) starts, or null when it
 * starts none and so belongs to its parent's. Configured prefixes win over the built-in rules, which match only the
 * cgroups Quest creates and standard systemd units; the root starts `other`.
 */
export function classifyCgroup(path: string, prefixes: CgroupPrefixes = {}): WorkloadGroup | null {
	for (const group of CONFIGURED_GROUPS)
		if (prefixes[group]?.some((prefix) => path === prefix || path.startsWith(prefix))) return group;
	if (path.includes("/quest-gate-") || USER_BACKGROUND.test(path)) return "gated";
	if (path.includes("/quest-worktree-")) return "worktree";
	if (path.endsWith("/nix-daemon.service")) return "nix";
	if (path.endsWith("/quest-records.service")) return "sender";
	return path === "/" ? "other" : null;
}

/** A host's hardware, null where its OS does not say. */
export interface HostSpec {
	host: string;
	/** `process.platform`, such as `linux`, `darwin`, or `win32`. */
	os: string;
	/** `process.arch`, such as `x64` or `arm64`. */
	arch: string;
	cpuModel: string | null;
	physicalCores: number | null;
	logicalCores: number;
	memTotalBytes: number;
	/** The size of the filesystem holding Quest's caches. */
	diskTotalBytes: number | null;
	/** Whether the host has a battery, so its throughput may vary with power. */
	isBattery: boolean | null;
}

/**
 * One workload group's use over an hour. CPU, memory, and I/O are exclusive of nested groups; memory leaves out the
 * inactive file cache, as the host's used memory does. PSI is the stall time of
 * the group's own cgroups, so nested groups' overlap, and is null for `other`, whose only cgroup is the root.
 */
export interface GroupUsage {
	cpuMs: number;
	memMeanBytes: number | null;
	memMaxBytes: number | null;
	ioReadBytes: number | null;
	ioWriteBytes: number | null;
	psiCpuSomeMs: number | null;
	psiCpuFullMs: number | null;
	psiMemSomeMs: number | null;
	psiMemFullMs: number | null;
	psiIoSomeMs: number | null;
	psiIoFullMs: number | null;
}

/** Host-wide pressure stall time over an hour, in ms. */
export interface HostPressure {
	cpuSome: number;
	cpuFull: number;
	memSome: number;
	memFull: number;
	ioSome: number;
	ioFull: number;
}

/** One host's resource use over one UTC clock hour `[start, end)`, null where its OS exposes no counter. */
export interface HostRollup {
	start: string;
	end: string;
	/** The 60-second samples that ended inside the hour. */
	samples: number;
	cpu: {
		userMs: number;
		systemMs: number;
		iowaitMs: number | null;
		idleMs: number;
		stealMs: number | null;
		load1mMean: number | null;
		load1mMax: number | null;
		/** Linux cgroup v2 only; groups with no configured prefix and no cgroup are left out. */
		groups: Partial<Record<WorkloadGroup, GroupUsage>> | null;
	};
	memory: {
		usedMeanBytes: number;
		usedP95Bytes: number;
		usedMaxBytes: number;
		availMinBytes: number;
		swapUsedMaxBytes: number | null;
		majorFaults: number | null;
		oomKills: number | null;
	};
	psi: HostPressure | null;
	disk: {
		freeMinBytes: number | null;
		totalBytes: number | null;
		readBytes: number | null;
		writeBytes: number | null;
		ioTimeMs: number | null;
		caches: { questTasksBytes: number | null; nixStoreBytes: number | null };
	};
	network: {
		overlayRxBytes: number;
		overlayTxBytes: number;
		physicalRxBytes: number;
		physicalTxBytes: number;
		rxDrops: number;
		txDrops: number;
	} | null;
	/**
	 * The most admission slots any sample saw held: agents the agent admission ledger counts against memory (admitted
	 * within its five-minute window and, if held, still running, so not every long-running agent), gated commands
	 * running, and callers queued for the gate.
	 */
	slots: { activeAgentsMax: number; activeGatesMax: number; queuedGatesMax: number };
}

/** Why a gate or agent launch waited. */
export const WAIT_REASONS = ["load", "memory", "queue"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

/** Whole milliseconds a gate run waited for admission, each counted toward exactly one reason. */
export type GateWaited = Record<WaitReason, number>;

export const GATE_CONTEXTS = ["agent", "ci", "land", "manual"] as const;
export type GateContext = (typeof GATE_CONTEXTS)[number];

/** The harnesses a gate run or admission wait may name its session for. */
export const HOST_HARNESSES = ["claude", "codex"] as const;

/** Resources a gate's cgroup accounted, null for counters its OS or kernel does not provide. */
export interface CommandMetrics {
	cpuMs: number | null;
	peakMemBytes: number | null;
	ioReadBytes: number | null;
	ioWriteBytes: number | null;
	cpuUserMs: number | null;
	cpuSystemMs: number | null;
	cpuThrottledMs: number | null;
	peakSwapBytes: number | null;
	oomKills: number | null;
	memHighEvents: number | null;
	ioReadOps: number | null;
	ioWriteOps: number | null;
	psiCpuMs: number | null;
	psiMemMs: number | null;
	psiIoMs: number | null;
}

const COMMAND_METRICS = [
	"cpuMs",
	"peakMemBytes",
	"ioReadBytes",
	"ioWriteBytes",
	"cpuUserMs",
	"cpuSystemMs",
	"cpuThrottledMs",
	"peakSwapBytes",
	"oomKills",
	"memHighEvents",
	"ioReadOps",
	"ioWriteOps",
	"psiCpuMs",
	"psiMemMs",
	"psiIoMs",
] as const satisfies readonly (keyof CommandMetrics)[];

/** The agent session a run or wait served, when its harness named one. */
interface Caller {
	harness?: (typeof HOST_HARNESSES)[number];
	session?: string;
}

/** One outermost `quest gate` run, as `host-runs/` logs it. */
export type HostGateRun = {
	kind: "gate";
	context: GateContext;
	/** `owner/repo` of the checkout's `origin`, or null. */
	repository: string | null;
	/** The unwrapped program and subcommand names, as `argvName` gives them. */
	command: string;
	recipe: string | null;
	task: string | null;
	crate: string | null;
	start: string;
	admitted: string | null;
	end: string;
	waitReason: WaitReason | null;
	/** Its wait split by reason, summing to `admitted ?? end` less `start`; omitted, never null, where unknown. */
	waited?: GateWaited;
	exit: number;
	cancelled: boolean;
} & CommandMetrics &
	Caller;

/**
 * A gate run as this host's `host-runs/` log keeps it: the uploaded fields plus the most working set (memory less
 * inactive file cache) a sample of its Linux scope saw, null where none was taken. Never uploaded.
 */
export type LoggedGateRun = HostGateRun & { peakWorkingSetBytes: number | null };

/** A wait before launching an agent. */
export type HostAdmitWait = { kind: "agent-admit"; start: string; end: string; waitReason: WaitReason } & Caller;

/** How one unit of a run got its outcome: run, replayed from this host's or a remote pass, or skipped by the diff. */
export const SAVING_OUTCOMES = ["ran", "hit-local", "hit-remote", "skipped-diff"] as const;
export type SavingOutcome = (typeof SAVING_OUTCOMES)[number];

/** One unit of a run and what it used or saved. */
export interface UnitSaving {
	/** The task's name, then `:` and the crate's for one crate. */
	unit: string;
	task: string;
	crate: string | null;
	outcome: SavingOutcome;
	/** Where the run whose resources a hit saves ran, or null when no opted-in producer measured them. */
	baselineProvenance: TaskProvenance | null;
	/** What this run of the unit took, or null when it did not run. */
	seconds: number | null;
	cpuMs: number | null;
	peakMemBytes: number | null;
	/** The recording run's measures a hit avoided, as baseline estimates, or null when its producer measured none. */
	savedSeconds: number | null;
	savedCpuMs: number | null;
	savedPeakMemBytes: number | null;
	/** How long a remote lookup and download took, or null for no remote hit. */
	remoteLatencyMs: number | null;
	/** The bytes of the reports it wrote or replayed, or null when it wrote none it kept. */
	reportBytes: number | null;
	/** The task cache key a hit was read by or a run's pass is or would be cached under, or null for none. */
	digest?: string | null;
	/** Whether a unit that ran passed; null exactly when it did not run. */
	passed?: boolean | null;
	/** When `quest test` looked the digest up in the cache, hit or miss, or null when it looked nothing up. */
	lookedUpAt?: string | null;
	/** When the batch of a unit that ran ended, the earliest its pass could serve another host; null when it did not run. */
	finishedAt?: string | null;
}

/** What one run's Nix invocations substituted, by substituter host (`peer` for an unlisted one), and built. */
export interface NixSubstitutions {
	substituters: Record<string, { paths: number; downloadBytes: number }>;
	builds: number;
}

/** The sum of all crates' measurements in one successful Cargo task run. */
export interface CargoBaseline {
	task: string;
	seconds: number | null;
	cpuMs: number | null;
}

/** One `quest test`, as `cache-savings/` logs it. */
export interface CacheSavingsSummary {
	kind: "run";
	at: string;
	/** The repository as `owner/repo`, from its `origin`, or null. */
	repository: string | null;
	tier: TaskTier;
	/** How long fingerprinting and capturing the dev shell took, or null when the run did neither. */
	devShellEvalMs: number | null;
	devShellCaptureMs: number | null;
	/** What the Nix runs of the run substituted and built, or null for a run with no Nix task. */
	nix: NixSubstitutions | null;
	units: UnitSaving[];
	/** Whole-task measurements have their own limit so crate outcomes cannot crowd them out. */
	cargoBaselines?: CargoBaseline[];
}

/** The configured local caches whose `/metrics` the sender scrapes. */
export const SCRAPE_SOURCES = ["mbx", "nix"] as const;

/** One configured cache's counters as deltas over `[start, end]`, as `cache-savings/` logs it; null for a counter either scrape lacked. */
export interface CacheScrapeDelta {
	kind: "scrape";
	source: (typeof SCRAPE_SOURCES)[number];
	start: string;
	end: string;
	counters: Record<string, number | null>;
}

/** One host's upload, its rollups and log entries each dated within the last week. */
export interface HostMetricsUpload {
	host: string;
	/** When the host built it. */
	at: string;
	spec: HostSpec;
	rollups: HostRollup[];
	gateRuns: HostGateRun[];
	admitWaits: HostAdmitWait[];
	cacheSavings: CacheSavingsSummary[];
	cacheScrapes: CacheScrapeDelta[];
}

const HOST_LIMIT = 100;
const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
/** The longest crate or npm package name a unit names, as the task cache keys one by. */
const UNIT_NAME_LIMIT = 200;
const RECIPE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const PLATFORM = /^[a-z0-9]{1,16}$/;
const SUBSTITUTER = /^(?:peer|[a-z0-9.-]{1,253})$/;
const COUNTER = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

const p = parser("host metrics upload");

/** An upload's entries dated before `now - HOST_METRICS_AGE` (plus a skew margin) removed, as the sender sends it. */
export function freshHostMetrics(upload: HostMetricsUpload, now: number): HostMetricsUpload {
	const cutoff = now - HOST_METRICS_AGE + SKEW;
	const fresh = (at: string) => Date.parse(at) >= cutoff;
	return {
		...upload,
		rollups: upload.rollups.filter((rollup) => fresh(rollup.start)),
		gateRuns: upload.gateRuns.filter((run) => fresh(run.start)),
		admitWaits: upload.admitWaits.filter((wait) => fresh(wait.start)),
		cacheSavings: upload.cacheSavings.filter((run) => fresh(run.at)),
		cacheScrapes: upload.cacheScrapes.filter((scrape) => fresh(scrape.start)),
	};
}

/** Whether an upload carries nothing beyond its host and spec. */
export function emptyHostMetrics(upload: HostMetricsUpload): boolean {
	return (
		upload.rollups.length +
			upload.gateRuns.length +
			upload.admitWaits.length +
			upload.cacheSavings.length +
			upload.cacheScrapes.length ===
		0
	);
}

/** The field checks of an upload and of each entry in it, dating every instant against `now` (epoch ms). */
function checks(now: number) {
	const { fail, isObject, exact, oneOf, flag } = p;
	const object = (v: unknown, keys: readonly string[], field: string): Record<string, unknown> => {
		if (!isObject(v)) return fail(`${field} is not an object`);
		exact(v, [...keys], field);
		for (const key of keys) if (!(key in v)) fail(`${field} lacks ${key}`);
		return v;
	};
	const whole = (v: unknown, field: string): number =>
		typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail(`${field} is not a whole number`);
	const real = (v: unknown, field: string): number =>
		typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fail(`${field} is not a non-negative number`);
	const maybe = <T>(v: unknown, read: (v: unknown, field: string) => T, field: string): T | null =>
		v === null ? null : read(v, field);
	const instant = (v: unknown, field: string): string => {
		const at = p.instant(v, field);
		const ms = Date.parse(at);
		if (ms < now - HOST_METRICS_AGE || ms > now + SKEW) fail(`${field} is not a time in the last week`);
		return at;
	};
	const ordered = (start: string, end: string, field: string) => {
		if (Date.parse(end) < Date.parse(start)) fail(`${field} ends before it starts`);
	};
	const line = (v: unknown, limit: number, field: string): string => {
		const text = typeof v === "string" ? v.trim() : "";
		return text !== "" && text.length <= limit && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
			? text
			: fail(`${field} is not one line of at most ${limit} characters`);
	};
	const matching = (v: unknown, pattern: RegExp, field: string): string =>
		typeof v === "string" && pattern.test(v) ? v : fail(`${field} is malformed`);
	// A legacy dotted identifier, or a Cargo crate or scoped npm package name.
	const unitName = (v: unknown, field: string): string =>
		typeof v === "string" && (NAME.test(v) || (v.length <= UNIT_NAME_LIMIT && isPackageUnitName(v)))
			? v
			: fail(`${field} is malformed`);
	const list = (v: unknown, limit: number, field: string): unknown[] =>
		Array.isArray(v) && v.length <= limit ? v : fail(`${field} is not an array of at most ${limit}`);
	const caller = (v: Record<string, unknown>, field: string): Caller => {
		if ((v.harness === undefined) !== (v.session === undefined)) fail(`${field} names a harness or session alone`);
		if (v.harness === undefined) return {};
		return {
			harness: oneOf(v.harness, HOST_HARNESSES, `${field}'s harness`),
			session: matching(v.session, SESSION, `${field}'s session`),
		};
	};
	const callerKeys = (v: Record<string, unknown>) => ["harness", "session"].filter((key) => key in v);

	const group = (v: unknown, field: string): GroupUsage => {
		const g = object(
			v,
			[
				"cpuMs",
				"memMeanBytes",
				"memMaxBytes",
				"ioReadBytes",
				"ioWriteBytes",
				"psiCpuSomeMs",
				"psiCpuFullMs",
				"psiMemSomeMs",
				"psiMemFullMs",
				"psiIoSomeMs",
				"psiIoFullMs",
			],
			field,
		);
		return {
			cpuMs: real(g.cpuMs, `${field}'s cpuMs`),
			memMeanBytes: maybe(g.memMeanBytes, real, `${field}'s memMeanBytes`),
			memMaxBytes: maybe(g.memMaxBytes, whole, `${field}'s memMaxBytes`),
			ioReadBytes: maybe(g.ioReadBytes, whole, `${field}'s ioReadBytes`),
			ioWriteBytes: maybe(g.ioWriteBytes, whole, `${field}'s ioWriteBytes`),
			psiCpuSomeMs: maybe(g.psiCpuSomeMs, real, `${field}'s psiCpuSomeMs`),
			psiCpuFullMs: maybe(g.psiCpuFullMs, real, `${field}'s psiCpuFullMs`),
			psiMemSomeMs: maybe(g.psiMemSomeMs, real, `${field}'s psiMemSomeMs`),
			psiMemFullMs: maybe(g.psiMemFullMs, real, `${field}'s psiMemFullMs`),
			psiIoSomeMs: maybe(g.psiIoSomeMs, real, `${field}'s psiIoSomeMs`),
			psiIoFullMs: maybe(g.psiIoFullMs, real, `${field}'s psiIoFullMs`),
		};
	};

	const rollup = (v: unknown): HostRollup => {
		const r = object(
			v,
			["start", "end", "samples", "cpu", "memory", "psi", "disk", "network", "slots"],
			"a rollup",
		);
		const start = instant(r.start, "a rollup's start");
		const end = instant(r.end, "a rollup's end");
		if (Date.parse(start) % HOUR !== 0 || Date.parse(end) - Date.parse(start) !== HOUR)
			fail("a rollup is not one UTC clock hour");
		const samples = whole(r.samples, "a rollup's samples");
		if (samples === 0 || samples > 120) fail("a rollup's samples is not 1 to 120");
		const c = object(
			r.cpu,
			["userMs", "systemMs", "iowaitMs", "idleMs", "stealMs", "load1mMean", "load1mMax", "groups"],
			"a rollup's cpu",
		);
		let groups: Partial<Record<WorkloadGroup, GroupUsage>> | null = null;
		if (c.groups !== null) {
			if (!isObject(c.groups)) return fail("a rollup's groups is not an object");
			groups = {};
			for (const [name, usage] of Object.entries(c.groups))
				groups[oneOf(name, WORKLOAD_GROUPS, "a rollup's group name")] = group(usage, `the group ${name}`);
		}
		const m = object(
			r.memory,
			[
				"usedMeanBytes",
				"usedP95Bytes",
				"usedMaxBytes",
				"availMinBytes",
				"swapUsedMaxBytes",
				"majorFaults",
				"oomKills",
			],
			"a rollup's memory",
		);
		const psi =
			r.psi === null
				? null
				: (() => {
						const keys = ["cpuSome", "cpuFull", "memSome", "memFull", "ioSome", "ioFull"] as const;
						const q = object(r.psi, keys, "a rollup's psi");
						return Object.fromEntries(
							keys.map((key) => [key, real(q[key], `a rollup's psi ${key}`)]),
						) as unknown as HostPressure;
					})();
		const d = object(
			r.disk,
			["freeMinBytes", "totalBytes", "readBytes", "writeBytes", "ioTimeMs", "caches"],
			"a rollup's disk",
		);
		const k = object(d.caches, ["questTasksBytes", "nixStoreBytes"], "a rollup's caches");
		const network =
			r.network === null
				? null
				: (() => {
						const keys = [
							"overlayRxBytes",
							"overlayTxBytes",
							"physicalRxBytes",
							"physicalTxBytes",
							"rxDrops",
							"txDrops",
						] as const;
						const n = object(r.network, keys, "a rollup's network");
						return Object.fromEntries(
							keys.map((key) => [key, whole(n[key], `a rollup's network ${key}`)]),
						) as unknown as NonNullable<HostRollup["network"]>;
					})();
		const l = object(r.slots, ["activeAgentsMax", "activeGatesMax", "queuedGatesMax"], "a rollup's slots");
		return {
			start,
			end,
			samples,
			cpu: {
				userMs: real(c.userMs, "a rollup's userMs"),
				systemMs: real(c.systemMs, "a rollup's systemMs"),
				iowaitMs: maybe(c.iowaitMs, real, "a rollup's iowaitMs"),
				idleMs: real(c.idleMs, "a rollup's idleMs"),
				stealMs: maybe(c.stealMs, real, "a rollup's stealMs"),
				load1mMean: maybe(c.load1mMean, real, "a rollup's load1mMean"),
				load1mMax: maybe(c.load1mMax, real, "a rollup's load1mMax"),
				groups,
			},
			memory: {
				usedMeanBytes: real(m.usedMeanBytes, "a rollup's usedMeanBytes"),
				usedP95Bytes: whole(m.usedP95Bytes, "a rollup's usedP95Bytes"),
				usedMaxBytes: whole(m.usedMaxBytes, "a rollup's usedMaxBytes"),
				availMinBytes: whole(m.availMinBytes, "a rollup's availMinBytes"),
				swapUsedMaxBytes: maybe(m.swapUsedMaxBytes, whole, "a rollup's swapUsedMaxBytes"),
				majorFaults: maybe(m.majorFaults, whole, "a rollup's majorFaults"),
				oomKills: maybe(m.oomKills, whole, "a rollup's oomKills"),
			},
			psi,
			disk: {
				freeMinBytes: maybe(d.freeMinBytes, whole, "a rollup's freeMinBytes"),
				totalBytes: maybe(d.totalBytes, whole, "a rollup's totalBytes"),
				readBytes: maybe(d.readBytes, whole, "a rollup's readBytes"),
				writeBytes: maybe(d.writeBytes, whole, "a rollup's writeBytes"),
				ioTimeMs: maybe(d.ioTimeMs, whole, "a rollup's ioTimeMs"),
				caches: {
					questTasksBytes: maybe(k.questTasksBytes, whole, "a rollup's questTasksBytes"),
					nixStoreBytes: maybe(k.nixStoreBytes, whole, "a rollup's nixStoreBytes"),
				},
			},
			network,
			slots: {
				activeAgentsMax: whole(l.activeAgentsMax, "a rollup's activeAgentsMax"),
				activeGatesMax: whole(l.activeGatesMax, "a rollup's activeGatesMax"),
				queuedGatesMax: whole(l.queuedGatesMax, "a rollup's queuedGatesMax"),
			},
		};
	};

	const GATE_KEYS = [
		"kind",
		"context",
		"repository",
		"command",
		"recipe",
		"task",
		"crate",
		"start",
		"admitted",
		"end",
		"waitReason",
		"exit",
		"cancelled",
		...COMMAND_METRICS,
	];
	const gateWaited = (v: unknown): GateWaited => {
		const w = object(v, WAIT_REASONS, "a gate run's waited");
		return Object.fromEntries(
			WAIT_REASONS.map((reason) => [reason, whole(w[reason], `a gate run's waited ${reason}`)]),
		) as GateWaited;
	};
	const gateRun = (v: unknown): HostGateRun => {
		if (!isObject(v)) return fail("a gate run is not an object");
		const g = object(v, [...GATE_KEYS, ...callerKeys(v), ...("waited" in v ? ["waited"] : [])], "a gate run");
		if (g.kind !== "gate") fail("a gate run's kind is not gate");
		const command = typeof g.command === "string" && isCommandName(g.command) ? g.command : null;
		if (command === null) fail("a gate run's command is not a program name");
		const start = instant(g.start, "a gate run's start");
		const end = instant(g.end, "a gate run's end");
		ordered(start, end, "a gate run");
		const admitted = maybe(g.admitted, instant, "a gate run's admitted");
		if (admitted !== null) {
			ordered(start, admitted, "a gate run's wait");
			ordered(admitted, end, "a gate run's run");
		}
		const exit = g.exit;
		if (typeof exit !== "number" || !Number.isSafeInteger(exit)) fail("a gate run's exit is not an integer");
		const metrics = Object.fromEntries(
			COMMAND_METRICS.map((key) => [key, maybe(g[key], real, `a gate run's ${key}`)]),
		) as unknown as CommandMetrics;
		return {
			kind: "gate",
			context: oneOf(g.context, GATE_CONTEXTS, "a gate run's context"),
			repository: maybe(g.repository, (r, f) => matching(r, REPOSITORY, f), "a gate run's repository"),
			command: command!,
			recipe: maybe(g.recipe, (r, f) => matching(r, RECIPE, f), "a gate run's recipe"),
			task: maybe(g.task, (r, f) => matching(r, NAME, f), "a gate run's task"),
			crate: maybe(g.crate, unitName, "a gate run's crate"),
			start,
			admitted,
			end,
			waitReason: maybe(g.waitReason, (r, f) => oneOf(r, WAIT_REASONS, f), "a gate run's waitReason"),
			...(g.waited !== undefined && { waited: gateWaited(g.waited) }),
			exit: exit as number,
			cancelled: flag(g.cancelled, "a gate run's cancelled"),
			...metrics,
			...caller(g, "a gate run"),
		};
	};

	const admitWait = (v: unknown): HostAdmitWait => {
		if (!isObject(v)) return fail("an admission wait is not an object");
		const w = object(v, ["kind", "start", "end", "waitReason", ...callerKeys(v)], "an admission wait");
		if (w.kind !== "agent-admit") fail("an admission wait's kind is not agent-admit");
		const start = instant(w.start, "an admission wait's start");
		const end = instant(w.end, "an admission wait's end");
		ordered(start, end, "an admission wait");
		return {
			kind: "agent-admit",
			start,
			end,
			waitReason: oneOf(w.waitReason, WAIT_REASONS, "an admission wait's waitReason"),
			...caller(w, "an admission wait"),
		};
	};

	const unit = (v: unknown, at: string): UnitSaving => {
		const optional = ["digest", "passed", "lookedUpAt", "finishedAt"] as const;
		const u = object(
			v,
			[
				...optional.filter((key) => isObject(v) && key in v),
				"unit",
				"task",
				"crate",
				"outcome",
				"baselineProvenance",
				"seconds",
				"cpuMs",
				"peakMemBytes",
				"savedSeconds",
				"savedCpuMs",
				"savedPeakMemBytes",
				"remoteLatencyMs",
				"reportBytes",
			],
			"a unit",
		);
		const task = matching(u.task, NAME, "a unit's task");
		const crate = maybe(u.crate, unitName, "a unit's crate");
		if (u.unit !== (crate === null ? task : `${task}:${crate}`)) fail("a unit's name is not its task and crate");
		const outcome = oneOf(u.outcome, SAVING_OUTCOMES, "a unit's outcome");
		const ran = outcome === "ran";
		const known: Pick<UnitSaving, (typeof optional)[number]> = {};
		if ("digest" in u) known.digest = maybe(u.digest, (x, f) => matching(x, DIGEST, f), "a unit's digest");
		if ("passed" in u) {
			if (ran !== (u.passed !== null)) fail("a unit's passed is not a boolean exactly when it ran");
			known.passed = maybe(u.passed, flag, "a unit's passed");
		}
		if ("lookedUpAt" in u) {
			known.lookedUpAt = maybe(u.lookedUpAt, instant, "a unit's lookedUpAt");
			if (known.lookedUpAt !== null && Date.parse(known.lookedUpAt) < Date.parse(at))
				fail("a unit's lookedUpAt is before its run's at");
		}
		if ("finishedAt" in u) {
			known.finishedAt = maybe(u.finishedAt, instant, "a unit's finishedAt");
			if (known.finishedAt !== null) {
				if (!ran) fail("a unit's finishedAt is set though it did not run");
				if (Date.parse(known.finishedAt) < Date.parse(known.lookedUpAt ?? at))
					fail("a unit's finishedAt is before its lookedUpAt or its run's at");
			}
		}
		return {
			unit: u.unit as string,
			task,
			crate,
			outcome,
			baselineProvenance: maybe(
				u.baselineProvenance,
				(r, f) => oneOf(r, TASK_PROVENANCES, f),
				"a unit's baselineProvenance",
			),
			seconds: maybe(u.seconds, real, "a unit's seconds"),
			cpuMs: maybe(u.cpuMs, real, "a unit's cpuMs"),
			peakMemBytes: maybe(u.peakMemBytes, real, "a unit's peakMemBytes"),
			savedSeconds: maybe(u.savedSeconds, real, "a unit's savedSeconds"),
			savedCpuMs: maybe(u.savedCpuMs, real, "a unit's savedCpuMs"),
			savedPeakMemBytes: maybe(u.savedPeakMemBytes, real, "a unit's savedPeakMemBytes"),
			remoteLatencyMs: maybe(u.remoteLatencyMs, real, "a unit's remoteLatencyMs"),
			reportBytes: maybe(u.reportBytes, whole, "a unit's reportBytes"),
			...known,
		};
	};

	const nix = (v: unknown): NixSubstitutions => {
		const n = object(v, ["substituters", "builds"], "a run's nix");
		if (!isObject(n.substituters)) return fail("a run's substituters is not an object");
		const entries = Object.entries(n.substituters);
		if (entries.length > HOST_METRICS_LIMITS.substituters) fail("a run names too many substituters");
		const substituters: NixSubstitutions["substituters"] = {};
		for (const [name, tally] of entries) {
			matching(name, SUBSTITUTER, "a substituter's name");
			const t = object(tally, ["paths", "downloadBytes"], "a substituter's tally");
			substituters[name] = {
				paths: whole(t.paths, "a substituter's paths"),
				downloadBytes: whole(t.downloadBytes, "a substituter's downloadBytes"),
			};
		}
		return { substituters, builds: whole(n.builds, "a run's builds") };
	};

	const cacheRun = (v: unknown): CacheSavingsSummary => {
		const keys = ["kind", "at", "repository", "tier", "devShellEvalMs", "devShellCaptureMs", "nix", "units"];
		if (isObject(v) && "cargoBaselines" in v) keys.push("cargoBaselines");
		const r = object(v, keys, "a cache-savings run");
		if (r.kind !== "run") fail("a cache-savings run's kind is not run");
		const cargoBaselines =
			"cargoBaselines" in r
				? list(
						r.cargoBaselines,
						HOST_METRICS_LIMITS.cargoBaselines,
						"a cache-savings run's cargoBaselines",
					).map((v) => {
						const b = object(v, ["task", "seconds", "cpuMs"], "a Cargo baseline");
						return {
							task: matching(b.task, NAME, "a Cargo baseline's task"),
							seconds: maybe(b.seconds, real, "a Cargo baseline's seconds"),
							cpuMs: maybe(b.cpuMs, real, "a Cargo baseline's cpuMs"),
						};
					})
				: undefined;
		if (cargoBaselines !== undefined && new Set(cargoBaselines.map((b) => b.task)).size !== cargoBaselines.length)
			fail("a Cargo baseline's task repeats");
		const at = instant(r.at, "a cache-savings run's at");
		return {
			kind: "run",
			at,
			repository: maybe(r.repository, (x, f) => matching(x, REPOSITORY, f), "a cache-savings run's repository"),
			tier: oneOf(r.tier, TASK_TIERS, "a cache-savings run's tier"),
			devShellEvalMs: maybe(r.devShellEvalMs, real, "a cache-savings run's devShellEvalMs"),
			devShellCaptureMs: maybe(r.devShellCaptureMs, real, "a cache-savings run's devShellCaptureMs"),
			nix: maybe(r.nix, nix, "a cache-savings run's nix"),
			units: list(r.units, HOST_METRICS_LIMITS.units, "a cache-savings run's units").map((u) => unit(u, at)),
			...(cargoBaselines === undefined ? {} : { cargoBaselines }),
		};
	};

	const scrape = (v: unknown): CacheScrapeDelta => {
		const r = object(v, ["kind", "source", "start", "end", "counters"], "a cache scrape");
		if (r.kind !== "scrape") fail("a cache scrape's kind is not scrape");
		const start = instant(r.start, "a cache scrape's start");
		const end = instant(r.end, "a cache scrape's end");
		ordered(start, end, "a cache scrape");
		if (!isObject(r.counters)) return fail("a cache scrape's counters is not an object");
		const entries = Object.entries(r.counters);
		if (entries.length > HOST_METRICS_LIMITS.counters) fail("a cache scrape has too many counters");
		return {
			kind: "scrape",
			source: oneOf(r.source, SCRAPE_SOURCES, "a cache scrape's source"),
			start,
			end,
			counters: Object.fromEntries(
				entries.map(([name, n]) => [
					matching(name, COUNTER, "a cache scrape's counter name"),
					maybe(n, real, `the counter ${name}`),
				]),
			),
		};
	};

	return {
		fail,
		isObject,
		object,
		line,
		matching,
		whole,
		real,
		maybe,
		flag,
		instant,
		list,
		rollup,
		gateRun,
		admitWait,
		cacheRun,
		scrape,
	};
}

/** One line of the `host-runs/` or `cache-savings/` logs. */
export type HostLogEntry = HostGateRun | HostAdmitWait | CacheSavingsSummary | CacheScrapeDelta;

/** One logged entry, checked as an upload would check it against `now` (epoch ms), or an error naming what it malforms. */
export function parseHostLogEntry(value: unknown, now: number): HostLogEntry {
	const c = checks(now);
	if (!c.isObject(value)) return c.fail("an entry is not an object");
	switch (value.kind) {
		case "gate": {
			// Older lines lack the local-only working-set peak; the upload never carries it.
			const { peakWorkingSetBytes, ...run } = value;
			if (peakWorkingSetBytes !== undefined)
				c.maybe(peakWorkingSetBytes, c.real, "a gate run's peakWorkingSetBytes");
			return c.gateRun(run);
		}
		case "agent-admit":
			return c.admitWait(value);
		case "run":
			return c.cacheRun(value);
		case "scrape":
			return c.scrape(value);
		default:
			return c.fail("an entry's kind is unknown");
	}
}

/**
 * A host metrics post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps all
 * of it or none. Every instant falls within the last week, allowing a few minutes of clock skew.
 */
export function parseHostMetrics(value: unknown, now: number): HostMetricsUpload {
	const {
		fail,
		object,
		line,
		matching,
		whole,
		maybe,
		flag,
		instant,
		list,
		rollup,
		gateRun,
		admitWait,
		cacheRun,
		scrape,
	} = checks(now);
	const root = object(
		value,
		["host", "at", "spec", "rollups", "gateRuns", "admitWaits", "cacheSavings", "cacheScrapes"],
		"the upload",
	);
	const host = line(root.host, HOST_LIMIT, "host");
	const at = instant(root.at, "at");

	const s = object(
		root.spec,
		[
			"host",
			"os",
			"arch",
			"cpuModel",
			"physicalCores",
			"logicalCores",
			"memTotalBytes",
			"diskTotalBytes",
			"isBattery",
		],
		"spec",
	);
	if (line(s.host, HOST_LIMIT, "spec's host") !== host) fail("spec's host is not the upload's");
	const logicalCores = whole(s.logicalCores, "spec's logicalCores");
	if (logicalCores === 0) fail("spec's logicalCores is zero");
	const spec: HostSpec = {
		host,
		os: matching(s.os, PLATFORM, "spec's os"),
		arch: matching(s.arch, PLATFORM, "spec's arch"),
		cpuModel: maybe(s.cpuModel, (v, f) => line(v, 200, f), "spec's cpuModel"),
		physicalCores: maybe(s.physicalCores, whole, "spec's physicalCores"),
		logicalCores,
		memTotalBytes: whole(s.memTotalBytes, "spec's memTotalBytes"),
		diskTotalBytes: maybe(s.diskTotalBytes, whole, "spec's diskTotalBytes"),
		isBattery: maybe(s.isBattery, flag, "spec's isBattery"),
	};

	const rollups = list(root.rollups, HOST_METRICS_LIMITS.rollups, "rollups").map(rollup);
	if (new Set(rollups.map((r) => r.start)).size !== rollups.length) fail("a rollup's hour repeats");
	return {
		host,
		at,
		spec,
		rollups,
		gateRuns: list(root.gateRuns, HOST_METRICS_LIMITS.gateRuns, "gateRuns").map(gateRun),
		admitWaits: list(root.admitWaits, HOST_METRICS_LIMITS.admitWaits, "admitWaits").map(admitWait),
		cacheSavings: list(root.cacheSavings, HOST_METRICS_LIMITS.cacheSavings, "cacheSavings").map(cacheRun),
		cacheScrapes: list(root.cacheScrapes, HOST_METRICS_LIMITS.cacheScrapes, "cacheScrapes").map(scrape),
	};
}
