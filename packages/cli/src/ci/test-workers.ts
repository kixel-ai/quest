import type { ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import { COMMAND_CPUS, type GateGrant } from "./gate";
import { commands, occupies, reservations } from "./lease-ledger";
import { JS_WORKER_CAP } from "./workers";

/** One task's units, run as one process. `cpus` is requested while waiting and replaced with the actual grant at admission.
 * Its `weight` is the declared CPU count, test-file count, or default used to divide spare workers. */
export type WorkerBatch = {
	task: Pick<ManifestTask, "cpus" | "run" | "workspace">;
	cpus: number;
	weight: number;
	/** Whether the batch can ask beside a waiting build, subject to its learned memory peak. */
	backfill: boolean;
};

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
	const all = commands(leases);
	const running = all.filter(occupies);
	const reserved = ({ cpus }: { cpus: number }) => Math.min(cpus, cpuBudget);
	const total = running.reduce((sum, lease) => sum + reserved(lease), 0);
	if (total > cpuBudget) return Math.min(callerCpus, Math.max(1, Math.floor((own.cpus * cpuBudget) / total)));
	if (own.task.cpus !== null) return Math.min(own.cpus, callerCpus);
	const bun = /\bbun(?:\s|$)/.test(own.task.run);
	const js = own.task.workspace === "js" || bun;
	const steadyFree =
		cpuBudget - running.filter(({ backfilled }) => !backfilled).reduce((sum, lease) => sum + reserved(lease), 0);
	// A backfilled JS/Bun suite passing a memory- or pressure-bound heavy waiter (whose CPUs fit without backfills)
	// stays at its reservation so it does not spawn surplus JS workers on a memory-constrained host.
	if (grant?.backfilled && js && all.some((lease) => !occupies(lease) && !lease.light && reserved(lease) <= steadyFree))
		return Math.min(own.cpus, callerCpus);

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
	let admittedCpus = 0;
	const include = (batch: WorkerBatch) => {
		surplus -= reserved(batch);
		if (batch.task.cpus === null) weight += batch.weight;
	};
	for (const batch of admitted) {
		admittedCpus += reserved(batch);
		include(batch);
	}
	// Derive `free` from external leases (`available`) and already-admitted batches so a concurrent same-process batch
	// whose SQLite lease committed before its `admitted` callback ran is counted once (in `ready`), not twice.
	let free = Math.max(0, available - admittedCpus);
	// After a build that cannot fit, only quick checks can still start in this wave.
	let blocked = false;
	for (const batch of ready) {
		if (blocked && !batch.backfill) continue;
		if (reserved(batch) > free) {
			blocked = true;
			continue;
		}
		free -= reserved(batch);
		include(batch);
	}
	// The just-admitted batch contributes its weight, even when it gets only its reservation.
	const extra = Math.floor((Math.max(0, surplus) * own.weight) / weight);
	return Math.min(own.cpus + extra, callerCpus, process.platform === "linux" && js ? JS_WORKER_CAP : Infinity);
}

/** The workers `own` starts with, from one to `limit`, beside every active batch. */
export function workerShare(limit: number, own: { weight: number }, active: { weight: number }[]): number {
	const total = active.reduce((sum, { weight }) => sum + weight, 0);
	return Math.min(limit, Math.max(1, Math.floor((limit * own.weight) / total)));
}
