// Agent admission: a coordinator starts or resumes an agent only while the host's memory has room for it and the
// gate's queue holds no CPU backlog: an agent mostly waits on its model, and its builds wait in the gate, but agents
// started faster than the gate drains only lengthen every build's queue wait. It only delays the next start: agents
// already running are never paused or stopped.
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { hostCaller, isoTime, logHostRun } from "./host-runs";
import { hostMetricsConsent, warnHostMetrics } from "./telemetry-config";

import {
	type Entry,
	type Host,
	LEDGER_VERSION,
	type Limits,
	type Waited,
	backlogged,
	claimDirectory,
	commandMemory,
	entryHost,
	fileHost,
	hostLimits,
	processStart,
	owner,
	sliceUser,
	usableMemory,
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
	memory: "waiting for free memory before starting an agent",
	queue: "waiting for gate queue backlog to drain before starting an agent",
};

/** What `admit` reads and writes, replaceable in tests. */
export interface AdmissionDependencies {
	/** The memory one more agent's work needs (see `commandMemory`). */
	need: number;
	/** The gate's host: its available memory, whether the first agent waits for it, and its ledger (see `backlogged`). */
	gate: Host;
	/** The gate's limits, whose CPU budget bounds its queue's backlog. */
	limits: Limits;
	/** The agents' ledger; only its clock, ledger, liveness, and sleep are used. */
	agents: Host<Entry>;
	/** A line for the user. */
	notice(text: string): void;
	/** Record a wait, with what held it longest, when this caller opted in to host metrics. */
	waited?(start: number, end: number, reason: keyof Waited): Promise<void>;
}

/** A launcher holds its admission until it exits. A coordinator can decline to wait. */
export interface AdmissionOptions {
	held?: number;
	tryOnly?: boolean;
}

/**
 * Claim a slot and return true. On a busy host, return false with `tryOnly`, otherwise wait.
 * The host has room while its available memory leaves
 * one agent's `need` after taking that much for each agent admitted in the last PENDING_MS whose launcher, if it has
 * one, still runs. With none pending, the memory check passes where `gate.idleFloor` is false, as on macOS. With
 * memory to spare, the agent also waits while the gate's queue is `backlogged`, so builds already queued drain first.
 *
 * `held` is the process that runs the agent, as `quest agent run` does; without it, as for a
 * coordinator's own sub-agent, nothing reports the agent's end.
 */
export async function admit(
	deps: AdmissionDependencies,
	signal: AbortSignal,
	{ held, tryOnly }: AdmissionOptions = {},
): Promise<boolean> {
	const holder = held === undefined ? {} : { pid: held, start: processStart(held) };
	const started = deps.agents.now();
	const waited: Waited = { memory: 0, queue: 0 };
	const shown = new Set<keyof Waited>();
	let last: keyof Waited = "memory";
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
			const memory =
				(pending.length === 0 && !deps.gate.idleFloor) ||
				deps.gate.memory() - pending.length * deps.need >= deps.need;
			const reason = !memory ? "memory" : backlogged(deps.limits, deps.gate) ? "queue" : null;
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
			last = reason;
			try {
				await deps.agents.sleep(AGENT_POLL_MS, signal);
			} finally {
				// Counted even when cancelled mid-sleep. A clock stepped backward measures no wait.
				waited[reason] += Math.max(0, deps.agents.now() - now);
			}
		}
	} finally {
		// What held the wait longest, or on a tie, as a wait cancelled before any time passed, what held it last.
		const reason = waited.queue === waited.memory ? last : waited.queue > waited.memory ? "queue" : "memory";
		if (shown.size > 0) await deps.waited?.(started, deps.agents.now(), reason);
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
 * The admission `quest agent` runs with: the host's own memory and ledgers. `env` is the agent's environment, which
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

/** The admission every `quest agent` command runs, held in an object so a test can replace it. */
export const admission = { admit };
