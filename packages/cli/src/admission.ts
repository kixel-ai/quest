// Agent admission: a coordinator starts or resumes an agent only while the host's memory has room for it, whatever
// the gate's slots hold: an agent mostly waits on its model, and its builds wait for slots in the gate. It only delays
// the next start: agents already running are never paused or stopped.
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { hostCaller, isoTime, logHostRun } from "./host-runs";
import { hostMetricsConsent, warnHostMetrics } from "./telemetry-config";

import {
	type Admission,
	type Host,
	type Limits,
	LEDGER_VERSION,
	claimDirectory,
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

/** How often a waiting coordinator checks the host's memory again. */
export const AGENT_POLL_MS = 5000;

/** What `admit` reads and writes, replaceable in tests. */
export interface AdmissionDependencies {
	/** The memory one more agent's work needs (see `hostLimits`). */
	limits: Limits;
	/** The host's available memory, as the gate reads it. */
	gate: Host;
	/** The host's usable memory, which bounds agents where available memory cannot be read, as on macOS. */
	usable: number;
	/** The agents' ledger; only its clock, ledger, liveness, and sleep are used. */
	agents: Host;
	/** A line for the user. */
	notice(text: string): void;
	/** Record a wait when this caller opted in to host metrics. */
	waited?(start: number, end: number): Promise<void>;
}

/**
 * Wait until the host can carry one more agent, then record it. The host has room while its available memory, or
 * where that cannot be read its usable memory, leaves one command's memory (`limits.memory`) after taking that much
 * for each agent admitted in the last PENDING_MS whose launcher, if it has one, still runs. The gate's slots and queue
 * do not count, so agents keep thinking and editing while builds fill the slots.
 *
 * `held` is the process that runs the agent, as `quest agent run` does; without it, as for a
 * coordinator's own sub-agent, nothing reports the agent's end.
 */
export async function admit(deps: AdmissionDependencies, signal: AbortSignal, held?: number): Promise<void> {
	const holder = held === undefined ? {} : { pid: held, start: processStart(held) };
	const started = deps.agents.now();
	let shown = false;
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
			const memory = Math.min(deps.gate.memory(), deps.usable);
			if (memory - pending.length * deps.limits.memory >= deps.limits.memory) {
				const entry: Admission = { id: randomUUID(), at: now, ...holder };
				if (deps.agents.publish(ledger, [...pending, entry])) return;
				continue;
			}
			if (!shown) {
				shown = true;
				deps.notice("waiting for free memory before starting an agent");
			}
			await deps.agents.sleep(AGENT_POLL_MS, signal);
		}
	} finally {
		if (shown) await deps.waited?.(started, deps.agents.now());
	}
}

/** The agents `ledger` counts against the host at `now`: admitted within PENDING_MS and, if held, still running. */
export function pendingAgents(agents: Host, ledger = agents.ledger(), now = agents.now()): Admission[] {
	return ledger.admissions.filter(
		(entry) => entry.at > now - PENDING_MS && (entry.pid === undefined || agents.running(entry)),
	);
}

/** The agents' ledger of this host, beside the gate's. */
export const agentsDirectory = (gate: string) =>
	join(dirname(dirname(gate)), `agents-v${LEDGER_VERSION}`, basename(gate));

/**
 * The admission `quest agent` runs with: the host's own limits and ledgers. `env` is the agent's environment, which
 * decides whether its builds run in the gate's scope, whose `background.slice` cap (see `sliceUser`) agents then read
 * with that uid, as the gate does.
 */
export function processAdmission(env: NodeJS.ProcessEnv, notice: (text: string) => void): AdmissionDependencies {
	const gate = claimDirectory();
	const uid = process.platform === "linux" ? sliceUser(owner(env).unit) : undefined;
	const usable = usableMemory(uid);
	const consent = hostMetricsConsent(env);
	return {
		limits: hostLimits(undefined, usable),
		gate: fileHost(gate, Date.now, uid),
		usable,
		agents: fileHost(agentsDirectory(gate)),
		notice,
		waited: consent
			? (start, end) =>
					consent(() =>
						logHostRun(
							{
								kind: "agent-admit",
								start: isoTime(start),
								end: isoTime(end),
								waitReason: "memory",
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
