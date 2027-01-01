import type { ManifestTask } from "@kixel-ai/quest-core/manifest";
import { COMMAND_CPUS, type GateGrant } from "./gate";
import { commands, occupies, reservations } from "./lease-ledger";
import { JS_WORKER_CAP } from "./workers";

/** One task's units, run as one process. `cpus` is requested while waiting and replaced with the actual grant at admission.
 * Its `weight` is the declared CPU count, test-file count, or default used to divide spare workers. */
export type WorkerBatch = { task: Pick<ManifestTask, "cpus" | "run" | "workspace">; cpus: number; weight: number };

/** Workers at launch, sharing the lease budget with admitted and ready batches. */
export function leasedWorkers(
	own: WorkerBatch,
	admitted: Iterable<WorkerBatch>,
	ready: WorkerBatch[],
	callerCpus: number,
	grant?: GateGrant,
	parent?: string,
): number {
	const cpuBudget = grant?.cpuBudget ?? Math.max(COMMAND_CPUS, callerCpus);
	const leases = grant?.leases ?? [];
	const running = commands(leases).filter(occupies);
	const reserved = ({ cpus }: { cpus: number }) => Math.min(cpus, cpuBudget);
	const total = running.reduce((sum, lease) => sum + reserved(lease), 0);
	// Reserve the learned peak, but don't manufacture extra workers from it. On a full host
	// this keeps a previously bursty task eligible to teach us its new, smaller peak.
	const base = own.task.cpus === null && grant ? grant.baselineCpus : own.cpus;
	if (total > cpuBudget) return Math.min(callerCpus, Math.max(1, Math.floor((base * cpuBudget) / total)));
	if (own.task.cpus !== null) return Math.min(own.cpus, callerCpus);

	// Our own commands share the allocation below, including the enclosing reservation they run on.
	const enclosing = parent && reservations(leases)(parent)?.id;
	const owners = new Set<string>();
	let available = cpuBudget;
	for (const lease of running) {
		if (lease.pid === process.pid || lease.id === enclosing) continue;
		available -= reserved(lease);
		if (!lease.light) owners.add(`${lease.host}:${lease.pid}`);
	}
	let surplus = Math.min(available, Math.floor(cpuBudget / (owners.size + 1)));
	let weight = 0;
	const include = (batch: WorkerBatch) => {
		surplus -= reserved(batch);
		if (batch.task.cpus === null) weight += batch.weight;
	};
	for (const batch of admitted) include(batch);
	let free = cpuBudget - total;
	// `ask()` queues one batch at a time. Nothing behind the first batch that cannot fit starts in this wave.
	for (const batch of ready) {
		free -= reserved(batch);
		if (free < 0) break;
		include(batch);
	}
	// The just-admitted batch contributes its weight, even when it gets only its baseline.
	const extra = Math.floor((Math.max(0, surplus) * own.weight) / weight);
	const bun = /\bbun(?:\s|$)/.test(own.task.run);
	return Math.min(
		base + extra,
		callerCpus,
		process.platform === "linux" && (own.task.workspace === "js" || bun) ? JS_WORKER_CAP : Infinity,
	);
}

/** The workers `own` starts with, from one to `limit`, beside every active batch. */
export function workerShare(limit: number, own: { weight: number }, active: { weight: number }[]): number {
	const total = active.reduce((sum, { weight }) => sum + weight, 0);
	return Math.min(limit, Math.max(1, Math.floor((limit * own.weight) / total)));
}
