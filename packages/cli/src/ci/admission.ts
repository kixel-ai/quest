// Defer new agents while memory is tight, CPU stalls persist or builds are backed up.
// Agents already running are never paused or stopped.
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { hostCaller, isoTime, logHostRun } from "../telemetry/host-runs";
import { type ProviderQuotaMap, readProviderQuota } from "../telemetry/provider-quota";
import { hostMetricsConsent, warnHostMetrics } from "../telemetry/telemetry-config";
import {
	claimDirectory,
	commandMemory,
	cpuStarved,
	type Entry,
	entryHost,
	fileHost,
	gateSnapshot,
	type Host,
	hostLimits,
	LEDGER_VERSION,
	type Limits,
	owner,
	processStart,
	sliceUser,
	usableMemory,
	type Waited,
} from "./gate";

/**
 * How long an admitted agent counts against the host's memory: an agent adds no gated work until its first build. Of
 * 263 sub-agents on one host over three weeks, the 126 that gated anything reached their first gated command in a
 * median of 133 seconds, and three quarters within 265; the rest never gated, so no later event ends the count.
 */
export const PENDING_MS = 5 * 60_000;

/** How often a waiting coordinator checks the host's memory and the gate's queue again. */
export const AGENT_POLL_MS = 5000;

/** What a waiting coordinator tells the user, by what holds it. */
const NOTICES: Record<keyof Waited, string> = {
	load: "waiting for CPU pressure to ease before starting an agent",
	memory: "waiting for free memory before starting an agent",
	queue: "waiting for gate queue backlog to drain before starting an agent",
};

/** What `admit` reads and writes, replaceable in tests. */
export interface AdmissionDependencies {
	/** The memory one more agent's work needs (see `commandMemory`). */
	need: number;
	/** The gate's host: its available memory, whether the first agent waits for it, and its ledger (see `gateSnapshot`). */
	gate: Host;
	/** The gate's limits, whose CPU budget bounds its queue's backlog. */
	limits: Limits;
	/** The agents' ledger; only its clock, ledger, liveness, and sleep are used. */
	agents: Host<Entry>;
	/** A line for the user. */
	notice(text: string): void;
	/** Record a wait, with what held it longest, when this caller opted in to host metrics. */
	waited?(start: number, end: number, reason: keyof Waited): Promise<void>;
	/** Fresh per-provider quota headroom exposed by `--probe` without affecting compute `ready`. */
	quota?(): ProviderQuotaMap;
}

/** A launcher holds its admission until it exits. A coordinator can decline to wait. */
export interface AdmissionOptions {
	held?: number;
	tryOnly?: boolean;
}

/** Read current capacity without claiming a slot or repairing ledger timestamps. */
export function probe(deps: AdmissionDependencies) {
	const result = capacity(deps, pendingAgents(deps.agents).length);
	const quota = deps.quota?.();
	return quota !== undefined && Object.keys(quota).length > 0 ? { ...result, quota } : result;
}

function capacity(deps: AdmissionDependencies, pending: number) {
	return evaluate(deps, pending, deps.gate.memory(), gateSnapshot(deps.limits, deps.gate));
}

function evaluate(
	{ gate: { idleFloor }, limits: { memory: total }, need }: AdmissionDependencies,
	pending: number,
	available: number,
	cpu: ReturnType<typeof gateSnapshot>,
) {
	const headroom = available - pending * need;
	const memory = (!idleFloor && pending === 0) || headroom >= need;
	const reason = !memory ? "memory" : cpuStarved(cpu.pressure) ? "load" : cpu.backlog ? "queue" : null;
	return { memory: { total, available, need, headroom }, pending, cpu, ready: reason === null, reason } as const;
}

/**
 * Claim a slot and return true. On a busy host, return false with `tryOnly`, otherwise wait.
 * The host has room while its available memory leaves
 * one agent's `need` after taking that much for each agent admitted in the last PENDING_MS whose launcher, if it has
 * one, still runs. With none pending, the memory check passes where `gate.idleFloor` is false, as on macOS. With
 * memory to spare, the agent also waits on sustained CPU stalls or a gate backlog.
 *
 * `held` is the process that runs the agent; without it, as for a
 * coordinator's own sub-agent, nothing reports the agent's end.
 */
export async function admit(
	deps: AdmissionDependencies,
	signal: AbortSignal,
	{ held, tryOnly }: AdmissionOptions = {},
): Promise<boolean> {
	const holder = held === undefined ? {} : { pid: held, start: processStart(held) };
	const started = deps.agents.now();
	const waited: Waited = { load: 0, memory: 0, queue: 0 };
	const shown = new Set<keyof Waited>();
	let longest: keyof Waited = "memory";
	try {
		for (;;) {
			signal.throwIfAborted();
			const ledger = deps.agents.ledger();
			const now = deps.agents.now();
			// A clock stepped backward dates an entry in the future; restart it from now, so it still expires.
			if (ledger.admissions.some((entry) => entry.at > now)) {
				deps.agents.publish(
					ledger,
					ledger.admissions.map((entry) => (entry.at > now ? { ...entry, at: now } : entry)),
				);
				continue;
			}
			const pending = pendingAgents(deps.agents, ledger, now);
			const { reason } = capacity(deps, pending.length);
			if (reason === null) {
				const entry: Entry = { id: randomUUID(), at: now, ...holder };
				if (deps.agents.publish(ledger, [...pending, entry])) return true;
				continue;
			}
			if (tryOnly) {
				deps.notice(`busy (${reason})`);
				return false;
			}
			// Each waiting call names what holds it once per reason, however long it waits.
			if (!shown.has(reason)) {
				shown.add(reason);
				deps.notice(NOTICES[reason]);
			}
			try {
				await deps.agents.sleep(AGENT_POLL_MS, signal);
			} finally {
				// Counted even when cancelled mid-sleep. A clock stepped backward measures no wait.
				waited[reason] += Math.max(0, deps.agents.now() - now);
				// On a tie, report the most recent of the longest waits.
				if (waited[reason] >= waited[longest]) longest = reason;
			}
		}
	} finally {
		if (shown.size > 0) await deps.waited?.(started, deps.agents.now(), longest);
	}
}

/** The agents `ledger` counts against the host at `now`: admitted within PENDING_MS and, if held, still running. */
export function pendingAgents(agents: Host<Entry>, ledger = agents.ledger(), now = agents.now()): Entry[] {
	return ledger.admissions.filter(
		(entry) => entry.at > now - PENDING_MS && (entry.pid === undefined || agents.running(entry)),
	);
}

/** The agents' ledger of this host, beside the gate's. */
const agentsDirectory = (gate: string) => join(dirname(dirname(gate)), `agents-v${LEDGER_VERSION}`, basename(gate));

/**
 * The admission `quest gate admit` runs with: the host's own memory and ledgers. `env` is the agent's environment, which
 * decides whether its builds run in the gate's scope, whose `background.slice` cap (see `sliceUser`) agents then read
 * with that uid, as the gate does.
 */
export function processAdmission(env: NodeJS.ProcessEnv, notice: (text: string) => void): AdmissionDependencies {
	const gate = claimDirectory();
	const uid = process.platform === "linux" ? sliceUser(owner(env).unit) : undefined;
	const consent = hostMetricsConsent(env);
	const limits = hostLimits(undefined, usableMemory(uid));
	return {
		need: commandMemory(limits.memory),
		gate: fileHost(gate, Date.now, uid),
		limits,
		agents: entryHost(agentsDirectory(gate)),
		notice,
		quota: () => readProviderQuota(env, Date.now()),
		waited: consent
			? (start, end, reason) =>
					consent(() =>
						logHostRun(
							{
								kind: "agent-admit",
								start: isoTime(start),
								end: isoTime(end),
								waitReason: reason,
								...hostCaller(env),
							},
							end,
							env,
						),
					).catch(warnHostMetrics)
			: undefined,
	};
}

/** Coordinator admission, held in an object so a test can replace it. */
export const admission = { admit };
