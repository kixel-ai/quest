// Defer new agents while memory is tight, the CPUs are saturated, or the gate is backed up.
// Agents already running are never paused or stopped.
import { setTimeout as sleep } from "node:timers/promises";
import type { GateWaited, WaitReason } from "@kixel-ai/quest-core/host-metrics";
import { hostCaller, isoTime, logHostRun } from "../telemetry/host-runs";
import { type ProviderQuotaMap, readProviderQuota } from "../telemetry/provider-quota";
import { hostMetricsConsent, warnHostMetrics } from "../telemetry/telemetry-config";
import {
	COMMAND_CPUS,
	commandMemory,
	type Host,
	Line,
	memorySaturated,
	reserved,
	SETTLE_MS,
	sustainedSaturated,
	thisHost,
} from "./gate";

/**
 * How long an admitted agent counts against the host's memory and CPU slots, less as it ages: it adds no gated work
 * until its first build, whose own memory and slot the gate then waits for. Of 263 sub-agents on one host over three
 * weeks, the 126 that gated anything reached their first gated command in a median of 133 seconds, when 56% of the
 * reservation is left, and three quarters within 265, when 12% is; the rest never gated, so no later event ends the
 * count.
 */
export const PENDING_MS = 5 * 60_000;

/** How often a waiting coordinator checks the host's memory, its CPU pressure, and the gate's queue again. */
const AGENT_POLL_MS = 5000;

/** What a waiting coordinator tells the user, by what holds it. */
const NOTICES: Record<WaitReason, string> = {
	load: "waiting for CPU pressure to ease before starting an agent",
	memory: "waiting for free memory before starting an agent",
	queue: "waiting for a free gate slot or the gate queue to drain before starting an agent",
};

/** What `admit` reads and writes, replaceable in tests. */
export interface AdmissionDependencies {
	/** The host's capacity, shared with the gate. */
	host: Host;
	/** The gate's line, whose tickets are the commands running and queued. */
	commands: Line;
	/** The admitted agents' line, whose tickets last PENDING_MS, since nothing reports an agent's end. */
	agents: Line;
	/** How often a waiting coordinator checks again. */
	poll?: number;
	/** A line for the user. */
	notice(text: string): void;
	/** Record a wait, with what held it longest, when this caller opted in to host metrics. */
	waited?(start: number, end: number, reason: WaitReason): Promise<void>;
	/** Fresh per-provider quota headroom exposed by `--probe` without affecting compute `ready`. */
	quota?(): ProviderQuotaMap;
}

/** Read current capacity without claiming a slot. */
export function probe(deps: AdmissionDependencies) {
	const result = capacity(deps);
	const quota = deps.quota?.();
	return quota !== undefined && Object.keys(quota).length > 0 ? { ...result, quota } : result;
}

/** Room for one more agent beside those admitted before ticket `own`, or beside all of them without one. */
function capacity({ host, commands, agents }: AdmissionDependencies, own = Infinity) {
	const { total, available } = host.memory();
	const need = commandMemory(total);
	const admitted = agents.tickets().filter(({ number }) => number < own);
	const pending = admitted.length;
	const now = agents.now();
	const share = admitted.reduce((sum, { number }) => sum + reserved(number, now, PENDING_MS), 0);
	const headroom = available - Math.round(share * need);
	const tickets = commands.tickets();
	const commandNow = commands.now();
	const runningTickets = tickets.filter(({ admitted }) => admitted !== undefined);
	const queuedTickets = tickets.filter(({ admitted }) => admitted === undefined);
	const running = runningTickets.length;
	const queued = queuedTickets.length;
	// Ticket numbers can run ahead of the clock when several commands arrive in the same millisecond.
	const sustainedQueue = queuedTickets.some(({ number }) => commandNow - number >= SETTLE_MS);
	// Match blocked() for the last waiter. A lone ticket between take() and admit() may start immediately.
	const settlingActive =
		queued > 1 || (queued === 1 && runningTickets.some(({ admitted }) => Math.abs(commandNow - admitted!) < SETTLE_MS));
	const budget = host.slots * COMMAND_CPUS;
	const runningCpu = running * COMMAND_CPUS;
	const queuedCpu = queued * COMMAND_CPUS;
	const pendingCpu = Math.round(share * COMMAND_CPUS);
	const cpu = {
		budget,
		running,
		runningCpu,
		queued,
		queuedCpu,
		backlog: runningCpu + queuedCpu + pendingCpu >= budget || sustainedQueue,
		pressure: host.pressure(),
	};
	const memory =
		!memorySaturated(host.memoryPressure?.() ?? null) && ((!host.idleFloor && pending === 0) || headroom >= need);
	const load = sustainedSaturated(cpu.pressure, settlingActive);
	const reason = !memory ? "memory" : load ? "load" : cpu.backlog ? "queue" : null;
	return { memory: { total, available, need, headroom }, pending, cpu, ready: reason === null, reason } as const;
}

/**
 * Claim room for one agent and return true. On a busy host, return false with `tryOnly`, otherwise wait. The host has
 * room while its CPUs are not saturated, running/queued commands plus pending agents' decaying slot reservations leave
 * a gate slot free, no command has waited a settling interval, and memory leaves one agent's need after reserving
 * that much for each agent just admitted, shrinking linearly to nothing over PENDING_MS. With none pending, the
 * memory check passes where `host.idleFloor` is false.
 */
export async function admit(
	deps: AdmissionDependencies,
	signal: AbortSignal,
	{ tryOnly }: { tryOnly?: boolean } = {},
): Promise<boolean> {
	const { agents } = deps;
	const started = agents.now();
	const waited: GateWaited = { load: 0, memory: 0, queue: 0 };
	const shown = new Set<WaitReason>();
	let longest: WaitReason = "memory";
	try {
		for (;;) {
			signal.throwIfAborted();
			let { reason } = capacity(deps);
			if (reason === null) {
				// Another coordinator may have claimed the same room, so check again behind its ticket.
				const own = agents.take();
				reason = capacity(deps, own).reason;
				if (reason === null) return true;
				agents.release(own);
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
		if (shown.size > 0) await deps.waited?.(started, agents.now(), longest);
	}
}

/** The admission `quest admit` runs with: this host's memory and lines. */
export function processAdmission(env: NodeJS.ProcessEnv, notice: (text: string) => void): AdmissionDependencies {
	const consent = hostMetricsConsent(env);
	return {
		host: thisHost,
		commands: new Line("commands", { env }),
		agents: new Line("agents", { env, lifetime: PENDING_MS }),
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
