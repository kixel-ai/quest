// The scheduling state contains no promises, signals or clocks. A wave first scans every unit in
// dependency order (including synchronous replays), then offers batches to the gate one at a time.
import type { ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import type { SchedulePlan } from "./test-plan";
import type { Unit } from "./test-types";
import type { WorkerBatch } from "./test-workers";

export const OUTCOMES = ["passed", "failed", "cancelled", "skipped"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type Batch = Omit<WorkerBatch, "task"> & {
	task: ManifestTask;
	units: Unit[];
	/** Sort order, independent of worker weight for JS suites with explicit CPU reservations. */
	order: number;
	/** Whether it goes ahead, since it ends in seconds, while a longer one holds the room others need. */
	quick: boolean;
};

export interface Scheduler {
	readonly outcomes: ReadonlyMap<Unit, Outcome>;
	readonly active: ReadonlySet<Unit>;
	readonly ready: readonly Batch[];
	/**
	 * Batches asking the host for room, in order: heavy ones, of which only the first holds a waiting lease, then at most
	 * one that can backfill beside it.
	 */
	readonly waiting: readonly Batch[];
	readonly admitted: readonly Batch[];
	readonly stopping: boolean;
	readonly failFast: boolean;
}

export function scheduler(failFast: boolean): Scheduler {
	return { outcomes: new Map(), active: new Set(), ready: [], waiting: [], admitted: [], stopping: false, failFast };
}

/** A main unit also waits on the entire fast phase. A failed prerequisite skips its dependents
 * immediately, even while another prerequisite drains. */
export function nextJob(state: Scheduler, graph: SchedulePlan, unit: Unit) {
	if (state.outcomes.has(unit) || state.active.has(unit)) return null;
	const { task } = unit;
	const { units, fast, unitProducers, taskProducers, chosenUnits } = graph;
	// JS packages run separately unless they share a report. Cargo always runs its exact selection.
	const alone = task.workspace === "js" && task.junit === null && task.metrics === null;
	const producers = (alone ? unitProducers.get(unit) : taskProducers.get(task.name))!;
	let waiting = false;
	for (const each of units) {
		if (!producers.has(each.task.name) && (fast.has(task.name) || !fast.has(each.task.name))) continue;
		const outcome = state.outcomes.get(each);
		if (outcome === undefined) waiting = true;
		else if (outcome !== "passed") return { kind: "skip", blocker: each } as const;
	}
	if (state.stopping || waiting) return null;
	if (graph.omitSetup(unit)) return { kind: "omit" } as const;
	return { kind: "prepare", units: alone ? [unit] : chosenUnits.get(task.name)! } as const;
}

export function enqueue(state: Scheduler, batch: Batch): Scheduler {
	const active = new Set(state.active);
	for (const unit of batch.units) active.add(unit);
	// Light work goes first, then the largest suites, which the run ends up waiting for.
	const ready = [...state.ready, batch].sort(
		(a, b) => Number(b.quick) - Number(a.quick) || (a.quick ? 0 : b.order - a.order),
	);
	return { ...state, ready, active };
}

/**
 * Have one more batch ask for room, or return `state` itself when none may. A second heavy waiter would reserve what the
 * first needs, so only a batch that can backfill asks beside one. The gate may size that batch as heavy once it asks,
 * which clears its `backfill` and lets the next light one ask.
 */
export function ask(state: Scheduler): Scheduler {
	const { ready, waiting } = state;
	const last = waiting.at(-1);
	if (last?.backfill) return state;
	const next = last === undefined ? ready[0] : ready.find((batch) => batch.backfill);
	if (next === undefined) return state;
	return { ...state, waiting: [...waiting, next], ready: ready.filter((each) => each !== next) };
}
export function admit(state: Scheduler, batch: Batch): Scheduler {
	if (!state.waiting.includes(batch)) throw new Error("unexpected gate admission");
	return { ...release(state, batch), admitted: [...state.admitted, batch] };
}
/** A gate may exit before it grants a lease. */
export function release(state: Scheduler, batch: Batch): Scheduler {
	const others = (batches: readonly Batch[]) => batches.filter((each) => each !== batch);
	return { ...state, waiting: others(state.waiting), admitted: others(state.admitted) };
}

/** On an interrupt even the queued gates receive the signal and return their cancellation status.
 * Fail-fast removes queued work immediately. Both wait for outstanding commands to finish. */
export function abort(state: Scheduler): Scheduler {
	return { ...state, stopping: true };
}
export function finish(state: Scheduler, unit: Unit, outcome: Outcome): Scheduler {
	const outcomes = new Map(state.outcomes).set(unit, outcome);
	const active = new Set(state.active);
	active.delete(unit);
	if (outcome !== "failed" || !state.failFast || state.stopping) return { ...state, outcomes, active };
	for (const batch of state.ready)
		for (const each of batch.units) {
			active.delete(each);
			outcomes.set(each, "cancelled");
		}
	return { ...state, outcomes, active, stopping: true, ready: [] };
}
