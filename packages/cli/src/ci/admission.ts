// Defer new agents while memory is tight, the CPUs are saturated, or the gate is backed up.
// Agents already running are never paused or stopped.
import { setTimeout as sleep } from "node:timers/promises";
import type { GateWaited, WaitReason } from "@kixel-ai/quest-core/host-metrics";
import { hostCaller, isoTime, logHostRun } from "../telemetry/host-runs";
import { type ProviderQuotaMap, readProviderQuota } from "../telemetry/provider-quota";
import { hostMetricsConsent, warnHostMetrics } from "../telemetry/telemetry-config";
import {
	backfillLimit,
	COMMAND_CPUS,
	commandMemory,
	committedMemory,
	type Host,
	headFitsWithoutBackfills,
	memorySaturated,
	type Pressure,
	reserved,
	SETTLE_MS,
	samplePressure,
	sustainedSaturated,
	thisHost,
	withHostSample,
} from "./gate";
import { type Command, commands, type Lease, LeaseLedger, occupies, PENDING_MS } from "./lease-ledger";

/** How often a waiting coordinator checks the host's memory, its CPU pressure, and the gate's queue again. */
const AGENT_POLL_MS = 5000;

/** What a waiting coordinator tells the user, by what holds it. */
const NOTICES: Record<WaitReason, string> = {
	load: "waiting for CPU pressure to ease before starting an agent",
	memory: "waiting for free memory before starting an agent",
	queue: "waiting for free CPUs or the gate queue to drain before starting an agent",
};

/** What `admit` reads and writes, replaceable in tests. */
export interface AdmissionDependencies {
	/** The host's capacity, shared with the gate. */
	host: Host;
	/** The host's leases: its commands, running and queued, and its admitted agents, since nothing reports an agent's end. */
	ledger: LeaseLedger;
	/** How often a waiting coordinator checks again. */
	poll?: number;
	/** Throw if the caller disconnected while sampling or claiming. */
	checkCaller?(): void;
	/** A line for the user. */
	notice(text: string): void;
	/** Record a wait, with what held it longest, when this caller opted in to host metrics. */
	waited?(start: number, end: number, reason: WaitReason): Promise<void>;
	/** Fresh per-provider quota headroom exposed by `--probe` without affecting compute `ready`. */
	quota?(): ProviderQuotaMap;
}

/** Read current capacity without claiming any. */
export function probe(deps: AdmissionDependencies, pressure = deps.host.pressure()) {
	const result = capacity(deps.host, deps.ledger.leases(), deps.ledger.now(), pressure);
	const quota = deps.quota?.();
	return quota !== undefined && Object.keys(quota).length > 0 ? { ...result, quota } : result;
}

/**
 * Committed memory (in bytes) of queued commands that can start beside `running` without waiting for a running
 * command to finish: priority waiters (which bypass the CPU budget while claiming free CPUs ahead of normal waiters),
 * the FIFO prefix of non-priority waiters fitting in remaining CPUs and memory, and up to `backfillLimit(cpuBudget)`
 * queued light commands (less those already backfilled) that can pass a blocked non-priority head. Queued memory is
 * capped at remaining headroom so memory-blocked waiters do not create false deficits.
 */
function admissibleQueuedMemory(
	host: Pick<Host, "cpuBudget" | "idleFloor">,
	queued: Command[],
	running: Command[],
	total: number,
	available: number,
	now: number,
): number {
	const { cpuBudget } = host;
	const cpusOf = ({ cpus }: Lease) => Math.min(cpus, cpuBudget);
	const memoryOf = ({ predictedBytes }: Lease) => Math.min(predictedBytes, total);
	const ordered = [...queued].sort((a, b) => Number(b.priority) - Number(a.priority) || a.seq - b.seq);
	let remainingCpus = Math.max(0, cpuBudget - running.reduce((sum, lease) => sum + cpusOf(lease), 0));
	let remainingMemory = Math.max(0, available - committedMemory(total, running, [], now));
	let backfillSlots = Math.max(0, backfillLimit(cpuBudget) - running.filter(({ backfilled }) => backfilled).length);
	const startedAhead: Command[] = [];
	let committed = 0;
	let priorityBlocked = false;
	let normalBlocked = false;
	let headPriority = false;
	let lightBlocked = false;
	for (const lease of ordered) {
		const cpus = cpusOf(lease);
		const memory = memoryOf(lease);
		if (lease.priority) {
			remainingCpus = Math.max(0, remainingCpus - cpus);
			if (priorityBlocked) continue;
			if (memory <= remainingMemory) {
				remainingMemory -= memory;
				committed += memory;
				startedAhead.push({ ...lease, backfilled: false, currentRssBytes: 0, growsFrom: now });
			} else {
				committed += remainingMemory;
				remainingMemory = 0;
				priorityBlocked = true;
				normalBlocked = true;
				headPriority = true;
			}
			continue;
		}
		if (!normalBlocked) {
			if (cpus <= remainingCpus && memory <= remainingMemory) {
				remainingCpus -= cpus;
				remainingMemory -= memory;
				committed += memory;
				startedAhead.push({ ...lease, backfilled: false, currentRssBytes: 0, growsFrom: now });
			} else {
				normalBlocked = true;
				if (cpus <= remainingCpus) {
					committed += remainingMemory;
					remainingMemory = 0;
				} else if (headFitsWithoutBackfills(host, lease, [...running, ...startedAhead], total, available, now)) {
					// Matches schedule()/backfills(): stop admitting light backfills once the head fits without them.
					lightBlocked = true;
				}
			}
			continue;
		}
		if (headPriority || !lease.light || lightBlocked || backfillSlots <= 0) continue;
		if (cpus <= remainingCpus && memory <= remainingMemory) {
			backfillSlots--;
			remainingCpus -= cpus;
			remainingMemory -= memory;
			committed += memory;
		} else {
			lightBlocked = true;
		}
	}
	return committed;
}

/** Room for one more agent beside `leases`. */
function capacity(host: Host, leases: Lease[], now: number, pressure: Pressure | null) {
	const { total, available } = host.memory();
	const need = commandMemory(total);
	const agents = leases.filter(({ kind }) => kind === "agent");
	const pending = agents.length;
	const share = agents.reduce((sum, { createdAt }) => sum + reserved(createdAt, now, PENDING_MS), 0);
	const all = commands(leases);
	const runningLeases = all.filter(occupies);
	const queuedLeases = all.filter((lease) => !occupies(lease));
	const running = runningLeases.length;
	const queued = queuedLeases.length;
	const sustainedQueue = queuedLeases.some(({ createdAt }) => now - createdAt >= SETTLE_MS);
	// Match schedule() for the last waiter.
	const settlingActive =
		queued > 1 || (queued === 1 && runningLeases.some(({ admittedAt }) => Math.abs(now - admittedAt!) < SETTLE_MS));
	const cpusOf = (each: Lease[]) => each.reduce((sum, { cpus }) => sum + cpus, 0);
	const budget = host.cpuBudget;
	const runningCpu = cpusOf(runningLeases);
	const queuedCpu = cpusOf(queuedLeases);
	const pendingCpu = Math.round(share * COMMAND_CPUS);
	const headroom =
		available -
		Math.round(share * need) -
		committedMemory(total, runningLeases, [], now) -
		admissibleQueuedMemory(host, queuedLeases, runningLeases, total, available, now);
	const cpu = {
		budget,
		running,
		runningCpu,
		queued,
		queuedCpu,
		backlog: runningCpu + queuedCpu + pendingCpu >= budget || sustainedQueue,
		pressure,
	};
	const memory =
		!memorySaturated(host.memoryPressure?.() ?? null) && ((!host.idleFloor && leases.length === 0) || headroom >= need);
	const load = sustainedSaturated(cpu.pressure, budget, settlingActive);
	const reason = !memory ? "memory" : load ? "load" : cpu.backlog ? "queue" : null;
	return { memory: { total, available, need, headroom }, pending, cpu, ready: reason === null, reason } as const;
}

/**
 * Claim room for one agent and return its lease. On a busy host, return false with `tryOnly`, otherwise wait. The host
 * has room while its CPUs are not saturated, the CPUs that running and queued commands and pending agents' decaying
 * shares reserve stay below its budget, no command has waited a settling interval, and memory leaves one agent's need
 * after command reservations and the shares of recently admitted agents, shrinking to nothing over PENDING_MS.
 * With no leases, the memory check passes where `host.idleFloor` is false.
 */
export async function admit(
	deps: AdmissionDependencies,
	signal: AbortSignal,
	{ tryOnly }: { tryOnly?: boolean } = {},
): Promise<string | false> {
	const { host, ledger } = deps;
	const started = ledger.now();
	const waited: GateWaited = { load: 0, memory: 0, queue: 0 };
	const shown = new Set<WaitReason>();
	let longest: WaitReason = "memory";
	let lease: string | undefined;
	try {
		for (;;) {
			signal.throwIfAborted();
			const pressure = await samplePressure(host, signal);
			signal.throwIfAborted();
			const claimed = withHostSample(
				ledger,
				host,
				(sampled, preLeases, now) => {
					capacity(sampled, preLeases, now, pressure);
				},
				(sampled, cap, sample) => {
					deps.checkCaller?.();
					return ledger.claimAgent(
						{ cpus: COMMAND_CPUS, predictedBytes: commandMemory(sampled.memory().total) },
						(leases, now) => capacity(sampled, cap(leases), now, pressure).reason,
						sample,
					);
				},
			);
			if ("id" in claimed) {
				lease = claimed.id;
				return lease;
			}
			const { reason } = claimed;
			if (tryOnly) {
				deps.notice(`busy (${reason})`);
				return false;
			}
			// Each waiting call names what holds it once per reason, however long it waits.
			if (!shown.has(reason)) {
				shown.add(reason);
				deps.notice(NOTICES[reason]);
			}
			const since = performance.now();
			try {
				await sleep(deps.poll ?? AGENT_POLL_MS, undefined, { signal });
			} finally {
				waited[reason] += performance.now() - since; // Counted even when cancelled mid-sleep.
				// On a tie, report the most recent of the longest waits.
				if (waited[reason] >= waited[longest]) longest = reason;
			}
		}
	} finally {
		// The caller cannot release an ID it never received, even if reporting the wait fails.
		let success = false;
		try {
			if (lease) deps.checkCaller?.();
			if (shown.size > 0) await deps.waited?.(started, ledger.now(), longest);
			success = true;
		} finally {
			if (lease && !success) ledger.release(lease);
		}
	}
}

/** The admission `quest admit` runs with: this host's capacity and leases. */
export function processAdmission(env: NodeJS.ProcessEnv, notice: (text: string) => void): AdmissionDependencies {
	const consent = hostMetricsConsent(env);
	return {
		host: thisHost,
		ledger: new LeaseLedger({ env }),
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
