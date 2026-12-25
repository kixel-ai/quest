import { type At, type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { DIGEST, TASK_PROVENANCES } from "@kixel-ai/quest-protocol/task-cache";
import { isPackageUnitName } from "@kixel-ai/quest-protocol/unit-name";
import { isCommandName } from "./command";
import { TASK_TIERS } from "./manifest";

// An opted-in host's upload to `POST /ingest/host-metrics`: the gate runs and agent admission waits it logged, and what
// caching saved it. Hardware specs, resource rollups, and cache scrapes stay in the body for hosts on an older `quest`;
// a current sender posts a minimal spec and none of the others. Names, counters, and task input digests only: no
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

/** Any instant in an upload. */
const instant = s.recent(HOST_METRICS_AGE, SKEW);
const matching = (pattern: RegExp, expected: string) => s.string({ pattern, expected });
const platform = matching(/^[a-z0-9]{1,16}$/, "a platform name");
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const taskName = matching(NAME, "a task name");
/** The longest crate or npm package name a unit names, as the task cache keys one by. */
const UNIT_NAME_LIMIT = 200;
/** A legacy dotted identifier, or a Cargo crate or scoped npm package name. */
const crateName = s.refine(s.string(), (name, at) => {
	if (!NAME.test(name) && (name.length > UNIT_NAME_LIMIT || !isPackageUnitName(name))) at.fail("is not a package name");
});
const repository = matching(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, "an owner/repo");
const hostName = s.trimmed(100);

const spec = s.object({
	host: hostName,
	/** `process.platform`, such as `linux`, `darwin`, or `win32`. */
	os: platform,
	/** `process.arch`, such as `x64` or `arm64`. */
	arch: platform,
	cpuModel: s.nullable(s.trimmed(200)),
	physicalCores: s.nullable(s.whole),
	logicalCores: s.ordinal,
	memTotalBytes: s.whole,
	/** The size of the filesystem holding Quest's caches. */
	diskTotalBytes: s.nullable(s.whole),
	/** Whether the host has a battery, so its throughput may vary with power. */
	isBattery: s.nullable(s.boolean),
});

/** A host's hardware, null where its OS does not say. */
export type HostSpec = Infer<typeof spec>;

const groupUsage = s.object({
	cpuMs: s.count,
	memMeanBytes: s.nullable(s.count),
	memMaxBytes: s.nullable(s.whole),
	ioReadBytes: s.nullable(s.whole),
	ioWriteBytes: s.nullable(s.whole),
	psiCpuSomeMs: s.nullable(s.count),
	psiCpuFullMs: s.nullable(s.count),
	psiMemSomeMs: s.nullable(s.count),
	psiMemFullMs: s.nullable(s.count),
	psiIoSomeMs: s.nullable(s.count),
	psiIoFullMs: s.nullable(s.count),
});

/**
 * One workload group's use over an hour. CPU, memory, and I/O are exclusive of nested groups; memory leaves out the
 * inactive file cache, as the host's used memory does. PSI is the stall time of
 * the group's own cgroups, so nested groups' overlap, and is null for `other`, whose only cgroup is the root.
 */
export type GroupUsage = Infer<typeof groupUsage>;

const pressure = s.object({
	cpuSome: s.count,
	cpuFull: s.count,
	memSome: s.count,
	memFull: s.count,
	ioSome: s.count,
	ioFull: s.count,
});

/** Host-wide pressure stall time over an hour, in ms. */
export type HostPressure = Infer<typeof pressure>;

const rollup = s.object({
	start: instant,
	end: instant,
	/** The 60-second samples that ended inside the hour. */
	samples: s.integer({ min: 1, max: 120 }),
	cpu: s.object({
		userMs: s.count,
		systemMs: s.count,
		iowaitMs: s.nullable(s.count),
		idleMs: s.count,
		stealMs: s.nullable(s.count),
		load1mMean: s.nullable(s.count),
		load1mMax: s.nullable(s.count),
		/** Linux cgroup v2 only; groups with no configured prefix and no cgroup are left out. */
		groups: s.nullable(s.record(s.enum(WORKLOAD_GROUPS), groupUsage)),
	}),
	memory: s.object({
		usedMeanBytes: s.count,
		usedP95Bytes: s.whole,
		usedMaxBytes: s.whole,
		availMinBytes: s.whole,
		swapUsedMaxBytes: s.nullable(s.whole),
		majorFaults: s.nullable(s.whole),
		oomKills: s.nullable(s.whole),
	}),
	psi: s.nullable(pressure),
	disk: s.object({
		freeMinBytes: s.nullable(s.whole),
		totalBytes: s.nullable(s.whole),
		readBytes: s.nullable(s.whole),
		writeBytes: s.nullable(s.whole),
		ioTimeMs: s.nullable(s.whole),
		caches: s.object({ questTasksBytes: s.nullable(s.whole), nixStoreBytes: s.nullable(s.whole) }),
	}),
	network: s.nullable(
		s.object({
			overlayRxBytes: s.whole,
			overlayTxBytes: s.whole,
			physicalRxBytes: s.whole,
			physicalTxBytes: s.whole,
			rxDrops: s.whole,
			txDrops: s.whole,
		}),
	),
	/**
	 * The most admission slots any sample saw held: agents the agent admission ledger counts against memory (admitted
	 * within its five-minute window and, if held, still running, so not every long-running agent), gated commands
	 * running, and callers queued for the gate.
	 */
	slots: s.object({ activeAgentsMax: s.whole, activeGatesMax: s.whole, queuedGatesMax: s.whole }),
});

/** One host's resource use over one UTC clock hour `[start, end)`, null where its OS exposes no counter. */
export type HostRollup = Infer<typeof rollup>;

/** Why a gate or agent launch waited. */
export const WAIT_REASONS = ["load", "memory", "queue"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

const gateWaited = s.object({ load: s.whole, memory: s.whole, queue: s.whole } satisfies Record<WaitReason, unknown>);

/** Whole milliseconds a gate run waited for admission, each counted toward exactly one reason. */
export type GateWaited = Infer<typeof gateWaited>;

export const GATE_CONTEXTS = ["agent", "ci", "land", "manual"] as const;
export type GateContext = (typeof GATE_CONTEXTS)[number];

/** The harnesses a gate run or admission wait may name its session for. */
export const HOST_HARNESSES = ["claude", "codex", "agy"] as const;

const commandMetrics = s.object({
	cpuMs: s.nullable(s.count),
	peakMemBytes: s.nullable(s.count),
	ioReadBytes: s.nullable(s.count),
	ioWriteBytes: s.nullable(s.count),
	cpuUserMs: s.nullable(s.count),
	cpuSystemMs: s.nullable(s.count),
	cpuThrottledMs: s.nullable(s.count),
	peakSwapBytes: s.nullable(s.count),
	oomKills: s.nullable(s.count),
	memHighEvents: s.nullable(s.count),
	ioReadOps: s.nullable(s.count),
	ioWriteOps: s.nullable(s.count),
	psiCpuMs: s.nullable(s.count),
	psiMemMs: s.nullable(s.count),
	psiIoMs: s.nullable(s.count),
});

/** Resources a gate run used, null where not measured, as in every run Quest now logs. */
export type CommandMetrics = Infer<typeof commandMetrics>;

/** The resources of a run nothing measured. */
export const UNMEASURED = Object.fromEntries(
	Object.keys(commandMetrics.shape).map((key) => [key, null]),
) as unknown as CommandMetrics;

/** The agent session a run or wait served, when its harness named one. */
const caller = {
	harness: s.optional(s.enum(HOST_HARNESSES)),
	session: s.optional(matching(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i, "a session ID")),
};

function checkCaller({ harness, session }: { harness?: string; session?: string }, at: At): void {
	if ((harness === undefined) !== (session === undefined)) at.fail("names a harness or session alone");
}

const gateRunFields = s.object({
	kind: s.literal("gate"),
	context: s.enum(GATE_CONTEXTS),
	/** `owner/repo` of the checkout's `origin`, or null. */
	repository: s.nullable(repository),
	/** The program and subcommand names, as `isCommandName` checks. */
	command: s.refine(s.string(), (command, at) => {
		if (!isCommandName(command)) at.fail("is not a program name");
	}),
	recipe: s.nullable(matching(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/, "a recipe name")),
	task: s.nullable(taskName),
	crate: s.nullable(crateName),
	start: instant,
	admitted: s.nullable(instant),
	end: instant,
	waitReason: s.nullable(s.enum(WAIT_REASONS)),
	/** From the first blocking reason until admission or interruption, excluding setup and cleanup. Omitted when unknown. */
	waited: s.optional(gateWaited),
	exit: s.integer(),
	cancelled: s.boolean,
	...commandMetrics.shape,
	...caller,
});

/** One outermost `quest gate` run, as `host-runs/` logs it. */
export type HostGateRun = Infer<typeof gateRunFields>;

const gateRun = s.refine(gateRunFields, (run, at) => {
	s.ordered(run, at);
	const { start, admitted, end } = run;
	if (admitted !== null && (Date.parse(admitted) < Date.parse(start) || Date.parse(end) < Date.parse(admitted)))
		at.fail("is outside its run", "admitted");
	checkCaller(run, at);
});

const admitWaitFields = s.object({
	kind: s.literal("agent-admit"),
	start: instant,
	end: instant,
	waitReason: s.enum(WAIT_REASONS),
	...caller,
});

/** A wait before launching an agent. */
export type HostAdmitWait = Infer<typeof admitWaitFields>;

const admitWait = s.refine(admitWaitFields, (wait, at) => {
	s.ordered(wait, at);
	checkCaller(wait, at);
});

/** How one unit of a run got its outcome: run, replayed from this host's or a remote pass, or skipped by the diff. */
export const SAVING_OUTCOMES = ["ran", "hit-local", "hit-remote", "skipped-diff"] as const;
export type SavingOutcome = (typeof SAVING_OUTCOMES)[number];

const unitSaving = s.object({
	/** The task's name, then `:` and the crate's for one crate. */
	unit: s.string(),
	task: taskName,
	crate: s.nullable(crateName),
	outcome: s.enum(SAVING_OUTCOMES),
	/** Where the run whose resources a hit saves ran, or null when no opted-in producer measured them. */
	baselineProvenance: s.nullable(s.enum(TASK_PROVENANCES)),
	/** What this run of the unit took, or null when it did not run. */
	seconds: s.nullable(s.count),
	cpuMs: s.nullable(s.count),
	peakMemBytes: s.nullable(s.count),
	/** The recording run's measures a hit avoided, as baseline estimates, or null when its producer measured none. */
	savedSeconds: s.nullable(s.count),
	savedCpuMs: s.nullable(s.count),
	savedPeakMemBytes: s.nullable(s.count),
	/** How long a remote lookup and download took, or null for no remote hit. */
	remoteLatencyMs: s.nullable(s.count),
	/** The bytes of the reports it wrote or replayed, or null when it wrote none it kept. */
	reportBytes: s.nullable(s.whole),
	/** The task cache key a hit was read by or a run's pass is or would be cached under, or null for none. */
	digest: s.optional(s.nullable(matching(DIGEST, "a hex SHA-256"))),
	/** Whether a unit that ran passed; null exactly when it did not run. */
	passed: s.optional(s.nullable(s.boolean)),
	/** When `quest test` looked the digest up in the cache, hit or miss, or null when it looked nothing up. */
	lookedUpAt: s.optional(s.nullable(instant)),
	/** When the batch of a unit that ran ended, the earliest its pass could serve another host; null when it did not run. */
	finishedAt: s.optional(s.nullable(instant)),
});

/** One unit of a run and what it used or saved. */
export type UnitSaving = Infer<typeof unitSaving>;

const nixSubstitutions = s.object({
	substituters: s.record(
		matching(/^(?:peer|[a-z0-9.-]{1,253})$/, "a substituter's host"),
		s.object({ paths: s.whole, downloadBytes: s.whole }),
		{ max: HOST_METRICS_LIMITS.substituters },
	),
	builds: s.whole,
});

/** What one run's Nix invocations substituted, by substituter host (`peer` for an unlisted one), and built. */
export type NixSubstitutions = Infer<typeof nixSubstitutions>;

const cargoBaseline = s.object({ task: taskName, seconds: s.nullable(s.count), cpuMs: s.nullable(s.count) });

/** The sum of all crates' measurements in one successful Cargo task run. */
export type CargoBaseline = Infer<typeof cargoBaseline>;

const cacheRunFields = s.object({
	kind: s.literal("run"),
	at: instant,
	/** The repository as `owner/repo`, from its `origin`, or null. */
	repository: s.nullable(repository),
	tier: s.enum(TASK_TIERS),
	/** How long fingerprinting and capturing the dev shell took, or null when the run did neither. */
	devShellEvalMs: s.nullable(s.count),
	devShellCaptureMs: s.nullable(s.count),
	/** What the Nix runs of the run substituted and built, or null for a run with no Nix task. */
	nix: s.nullable(nixSubstitutions),
	units: s.array(unitSaving, { max: HOST_METRICS_LIMITS.units }),
	/** Whole-task measurements have their own limit so crate outcomes cannot crowd them out. */
	cargoBaselines: s.optional(
		s.array(cargoBaseline, { max: HOST_METRICS_LIMITS.cargoBaselines, unique: (baseline) => baseline.task }),
	),
});

/** One `quest test`, as `cache-savings/` logs it. */
export type CacheSavingsSummary = Infer<typeof cacheRunFields>;

const cacheRun = s.refine(cacheRunFields, ({ at: began, units }, at) => {
	for (const [index, { unit, task, crate, outcome, passed, lookedUpAt, finishedAt }] of units.entries()) {
		const refuse = (problem: string, field: keyof UnitSaving) => at.fail(problem, "units", index, field);
		if (unit !== (crate === null ? task : `${task}:${crate}`)) refuse("is not its task and crate", "unit");
		const ran = outcome === "ran";
		if (passed !== undefined && ran !== (passed !== null)) refuse("is not a boolean exactly when it ran", "passed");
		if (lookedUpAt && Date.parse(lookedUpAt) < Date.parse(began)) refuse("is before its run's at", "lookedUpAt");
		if (!finishedAt) continue;
		if (!ran) refuse("is set though it did not run", "finishedAt");
		if (Date.parse(finishedAt) < Date.parse(lookedUpAt ?? began))
			refuse("is before its lookedUpAt or its run's at", "finishedAt");
	}
});

/** The local caches whose `/metrics` an older sender scraped. */
export const SCRAPE_SOURCES = ["mbx", "nix"] as const;

const scrape = s.object({
	kind: s.literal("scrape"),
	source: s.enum(SCRAPE_SOURCES),
	start: instant,
	end: instant,
	counters: s.record(matching(/^[A-Za-z][A-Za-z0-9]{0,63}$/, "a counter's name"), s.nullable(s.count), {
		max: HOST_METRICS_LIMITS.counters,
	}),
});

/** One cache's counters as deltas over `[start, end]`, as an older sender scraped them; null for a counter either scrape lacked. */
export type CacheScrapeDelta = Infer<typeof scrape>;

const uploadFields = s.object({
	host: hostName,
	/** When the host built it. */
	at: instant,
	spec,
	rollups: s.array(
		s.refine(rollup, ({ start, end }, at) => {
			if (Date.parse(start) % HOUR !== 0 || Date.parse(end) - Date.parse(start) !== HOUR)
				at.fail("is not one UTC clock hour");
		}),
		{ max: HOST_METRICS_LIMITS.rollups, unique: (each) => each.start },
	),
	gateRuns: s.array(gateRun, { max: HOST_METRICS_LIMITS.gateRuns }),
	admitWaits: s.array(admitWait, { max: HOST_METRICS_LIMITS.admitWaits }),
	cacheSavings: s.array(cacheRun, { max: HOST_METRICS_LIMITS.cacheSavings }),
	cacheScrapes: s.array(s.refine(scrape, s.ordered), { max: HOST_METRICS_LIMITS.cacheScrapes }),
});

/** One host's upload, its rollups and log entries each dated within the last week. */
export type HostMetricsUpload = Infer<typeof uploadFields>;

const upload = s.refine(uploadFields, ({ host, spec }, at) => {
	if (spec.host !== host) at.fail("is not the upload's", "spec", "host");
});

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

const LABEL = "host metrics upload";

const logEntry = s.union(gateRun, admitWait, cacheRun);

/** One line of the `host-runs/` or `cache-savings/` logs. */
export type HostLogEntry = Infer<typeof logEntry>;

/** One logged entry, checked as an upload would check it against `now` (epoch ms), or an error naming what it malforms. */
export function parseHostLogEntry(value: unknown, now: number): HostLogEntry {
	let entry = value;
	if (typeof value === "object" && value !== null && "kind" in value && value.kind === "gate") {
		// Lines earlier versions logged also carry two local-only fields.
		const { peakWorkingSetBytes: _, lane: __, ...run } = value as Record<string, unknown>;
		entry = run;
	}
	return parse(logEntry, entry, LABEL, { now });
}

/**
 * A host metrics post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps all
 * of it or none. Every instant falls within the last week, allowing a few minutes of clock skew.
 */
export const parseHostMetrics = (value: unknown, now: number): HostMetricsUpload =>
	parse(upload, value, LABEL, { now });
