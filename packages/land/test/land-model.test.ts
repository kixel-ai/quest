import { expect, test } from "bun:test";

import {
	type QueueKernelPick,
	type QueueKernelState,
	queueKernelInitial,
	queueKernelTransitions,
} from "../src/land-queue";

const picks = (mask: number): QueueKernelPick[] =>
	Array.from(
		{ length: 3 },
		(_, index): QueueKernelPick => ({ number: index + 1, gate: mask & (1 << index) ? "pass" : "fail" }),
	);

function reachable(initial: QueueKernelState): QueueKernelState[] {
	const queue: { state: QueueKernelState; depth: number }[] = [{ state: initial, depth: 0 }];
	const seen = new Set<string>();
	const states: QueueKernelState[] = [];
	while (queue.length > 0) {
		const { state, depth } = queue.shift()!;
		const key = JSON.stringify(state);
		if (seen.has(key)) continue;
		seen.add(key);
		states.push(state);
		if (depth < 8)
			for (const transition of queueKernelTransitions(state)) queue.push({ state: transition.state, depth: depth + 1 });
	}
	return states;
}

test("exhaustive bounded BFS never fast-forwards a failed head", () => {
	for (let mask = 0; mask < 8; mask++) {
		const all = picks(mask);
		for (const state of reachable(queueKernelInitial(all))) {
			expect(
				new Set([...state.landed, ...state.dropped, ...state.active, ...state.restoreRefused]).size,
			).toBeLessThanOrEqual(all.length);
			if (state.phase === "landing") {
				for (const number of state.active) expect(all.find((pick) => pick.number === number)?.gate).toBe("pass");
			}
			for (const number of state.landed) expect(all.find((pick) => pick.number === number)?.gate).toBe("pass");
		}
	}
});

test("restore refusal ejects one pick and leaves the other picks schedulable", () => {
	const initial = queueKernelInitial([
		{ number: 1, gate: "pass" },
		{ number: 2, gate: "pass" },
	]);
	const picked = queueKernelTransitions(initial).find(
		({ action }) => action.type === "pick" && action.numbers[0] === 1,
	)!.state;
	const building = queueKernelTransitions(picked).find(({ action }) => action.type === "build")!.state;
	const landing = queueKernelTransitions(building).find(({ action }) => action.type === "fast_forward")!.state;
	const refused = queueKernelTransitions(landing).find(({ action }) => action.type === "restore_refused")!.state;
	expect(refused.restoreRefused).toEqual([1]);
	const next = queueKernelTransitions(refused).find(
		({ action }) => action.type === "pick" && action.numbers[0] === 2,
	)!.state;
	expect(next.active).toEqual([2]);
});

test("two distinct failures on one runner pause recovery for thirty minutes", () => {
	const initial = queueKernelInitial([
		{ number: 1, gate: "pass" },
		{ number: 2, gate: "pass" },
	]);
	const fault = (state: QueueKernelState, number: number, at: number) => {
		const picked = queueKernelTransitions(state).find(
			({ action }) => action.type === "pick" && action.numbers[0] === number,
		)!.state;
		const building = queueKernelTransitions(picked).find(({ action }) => action.type === "build")!.state;
		return queueKernelTransitions(building).find(
			({ action }) =>
				action.type === "runner_fault" && action.number === number && action.at === at && action.runner === "runner-a",
		)!.state;
	};
	const one = fault(initial, 1, 0);
	const two = fault(one, 2, 10);
	expect(two.pausedUntil).toBe(40);
	expect(queueKernelTransitions(two).some(({ action }) => action.type === "pick")).toBe(false);
	const advanced = queueKernelTransitions(two).find(
		({ action }) => action.type === "advance" && action.at === 62,
	)!.state;
	expect(queueKernelTransitions(advanced).some(({ action }) => action.type === "pick")).toBe(true);
	const requeued = queueKernelTransitions(two).find(
		({ action }) => action.type === "requeue" && action.number === 1,
	)!.state;
	expect(queueKernelTransitions(requeued).some(({ action }) => action.type === "pick")).toBe(false);
});

test("restore refusal stays quarantined until its head moves and then requeues", () => {
	const initial = queueKernelInitial([{ number: 1, gate: "pass" }]);
	const picked = queueKernelTransitions(initial).find(({ action }) => action.type === "pick")!.state;
	const building = queueKernelTransitions(picked).find(({ action }) => action.type === "build")!.state;
	const landing = queueKernelTransitions(building).find(({ action }) => action.type === "fast_forward")!.state;
	const refused = queueKernelTransitions(landing).find(({ action }) => action.type === "restore_refused")!.state;
	expect(queueKernelTransitions(refused).some(({ action }) => action.type === "pick")).toBe(false);
	const moved = queueKernelTransitions(refused).find(({ action }) => action.type === "move_head")!.state;
	const restored = queueKernelTransitions(moved).find(({ action }) => action.type === "restore")!.state;
	expect(restored.requeued).toEqual([1]);
});

test("dequeueing a waiting pick does not strand an active candidate", () => {
	const initial = queueKernelInitial([
		{ number: 1, gate: "pass" },
		{ number: 2, gate: "pass" },
	]);
	const batch = queueKernelTransitions(initial).find(
		({ action }) => action.type === "pick" && action.numbers.length === 2,
	)!.state;
	const building = queueKernelTransitions(batch).find(({ action }) => action.type === "build")!.state;
	const dequeued = queueKernelTransitions(building).find(
		({ action }) => action.type === "dequeue" && action.number === 2,
	)!.state;
	expect(dequeued.phase).toBe("building");
	expect(dequeued.active).toEqual([1]);
});
