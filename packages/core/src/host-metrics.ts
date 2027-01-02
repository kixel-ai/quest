import { type At, type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { isPackageUnitName } from "@kixel-ai/quest-protocol/unit-name";
import { isCommandName } from "./command";

// An opted-in host's upload to `POST /ingest/host-metrics`: the gate runs and agent admission waits it logged.
// Names and resource counters only: no command arguments, paths, or other text that could carry a secret.

const HOUR = 3_600_000;

/** How old any instant in an upload may be, in ms: the sender drops older entries, and the server refuses them. */
export const HOST_METRICS_AGE = 7 * 24 * HOUR;

/** How far the host's clock may run ahead of the server's. */
const SKEW = 5 * 60_000;

/** Bounds on one upload, past any real hour's, so a peer cannot make the server hold an unbounded body. */
export const HOST_METRICS_LIMITS = {
	gateRuns: 20_000,
	admitWaits: 5_000,
} as const;

/** Any instant in an upload. */
const instant = s.recent(HOST_METRICS_AGE, SKEW);
const matching = (pattern: RegExp, expected: string) => s.string({ pattern, expected });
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

/** Why a gate or agent launch waited. */
const WAIT_REASONS = ["load", "memory", "queue"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

const gateWaited = s.object({ load: s.whole, memory: s.whole, queue: s.whole } satisfies Record<WaitReason, unknown>);

/** Whole milliseconds a gate run waited for admission, each counted toward exactly one reason. */
export type GateWaited = Infer<typeof gateWaited>;

const GATE_CONTEXTS = ["agent", "ci", "land", "manual"] as const;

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

/** Resources a gate run used. Linux cgroup scopes populate CPU and peak memory, with null elsewhere. */
type CommandMetrics = Infer<typeof commandMetrics>;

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

const upload = s.object({
	host: hostName,
	/** When the host built it. */
	at: instant,
	gateRuns: s.array(gateRun, { max: HOST_METRICS_LIMITS.gateRuns }),
	admitWaits: s.array(admitWait, { max: HOST_METRICS_LIMITS.admitWaits }),
});

/** One host's upload, its log entries each dated within the last week. */
export type HostMetricsUpload = Infer<typeof upload>;

/** An upload's entries dated before `now - HOST_METRICS_AGE` (plus a skew margin) removed, as the sender sends it. */
export function freshHostMetrics(upload: HostMetricsUpload, now: number): HostMetricsUpload {
	const cutoff = now - HOST_METRICS_AGE + SKEW;
	const fresh = (at: string) => Date.parse(at) >= cutoff;
	return {
		...upload,
		gateRuns: upload.gateRuns.filter((run) => fresh(run.start)),
		admitWaits: upload.admitWaits.filter((wait) => fresh(wait.start)),
	};
}

/** Whether an upload carries no gate runs or admission waits. */
export function emptyHostMetrics(upload: HostMetricsUpload): boolean {
	return upload.gateRuns.length === 0 && upload.admitWaits.length === 0;
}

const LABEL = "host metrics upload";

const logEntry = s.union(gateRun, admitWait);

/** One line of the `host-runs/` logs. */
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
