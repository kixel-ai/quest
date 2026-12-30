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
			for (const number of state.dropped) {
				const accounted =
					state.handedBack.includes(number) ||
					state.dequeued.includes(number) ||
					state.recoverable.includes(number) ||
					state.requeued.includes(number) ||
					state.faults.some((fault) => fault.number === number);
				expect(accounted).toBe(true);
			}
			expect(
				new Set([...state.landed, ...state.dropped, ...state.dequeued, ...state.active, ...state.restoreRefused]).size,
			).toBeLessThanOrEqual(all.length);
			expect(state.requeued.every((number) => all.some((pick) => pick.number === number))).toBe(true);
			const next = queueKernelTransitions(state);
			for (const pick of all) {
				const terminal =
					state.landed.includes(pick.number) ||
					state.handedBack.includes(pick.number) ||
					state.dequeued.includes(pick.number) ||
					state.restoreRefused.includes(pick.number);
				const active = state.active.includes(pick.number);
				const canPick = next.some(({ action }) => action.type === "pick" && action.numbers.includes(pick.number));
				const canRequeue = next.some(({ action }) => action.type === "requeue" && action.number === pick.number);
				const canStartRequeue = next.some(
					({ action }) => action.type === "start_requeue" && action.number === pick.number,
				);
				const waitingBehindSuspects =
					state.suspects !== undefined &&
					state.suspects.length > 0 &&
					!state.suspects.slice(0, Math.ceil(state.suspects.length / 2)).includes(pick.number);
				const waitingForCandidate = state.phase !== "idle";
				expect(
					terminal ||
						active ||
						canPick ||
						canRequeue ||
						canStartRequeue ||
						waitingBehindSuspects ||
						waitingForCandidate,
				).toBe(true);
			}
			for (const number of state.restoreRefused) {
				expect(next.some(({ action }) => action.type === "pick" && action.numbers.includes(number))).toBe(false);
				if (state.movedHeads.includes(number))
					expect(next.some(({ action }) => action.type === "restore" && action.number === number)).toBe(true);
			}
			if (state.pausedUntil !== null && state.now < state.pausedUntil) {
				for (const number of state.recoverable) {
					if (state.dropped.includes(number) && !state.requeuing.includes(number)) {
						expect(next.some(({ action }) => action.type === "requeue" && action.number === number)).toBe(false);
						expect(next.some(({ action }) => action.type === "start_requeue" && action.number === number)).toBe(true);
					}
				}
			}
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

test("infrastructure failure retries a batch once before bisection", () => {
	const initial = queueKernelInitial([
		{ number: 1, gate: "pass" },
		{ number: 2, gate: "pass" },
	]);
	const picked = queueKernelTransitions(initial).find(
		({ action }) => action.type === "pick" && action.numbers.length === 2,
	)!.state;
	const building = queueKernelTransitions(picked).find(({ action }) => action.type === "build")!.state;
	const retried = queueKernelTransitions(building).find(
		({ action }) => action.type === "fail_candidate" && action.infrastructure && !action.retried,
	)!.state;
	expect(retried.requeued).toEqual([1, 2]);
	expect(retried.dropped).toEqual([]);
	const secondAttempt = { ...retried, phase: "building" as const, active: [1, 2] };
	const bisected = queueKernelTransitions(secondAttempt).find(
		({ action }) => action.type === "fail_candidate" && action.infrastructure && action.retried,
	)!.state;
	expect(bisected.dropped).toEqual([]);
	expect(bisected.suspects).toEqual([1, 2]);
});

test("two distinct failures on one runner pause recovery for thirty minutes", () => {
	const initial = queueKernelInitial([
		{ number: 1, gate: "pass" },
		{ number: 2, gate: "pass" },
		{ number: 3, gate: "pass" },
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
	expect(queueKernelTransitions(two).some(({ action }) => action.type === "pick")).toBe(true);
	const advanced = queueKernelTransitions(two).find(
		({ action }) => action.type === "advance" && action.at === 62,
	)!.state;
	expect(queueKernelTransitions(two).some(({ action }) => action.type === "requeue")).toBe(false);
	const started = queueKernelTransitions(two).find(
		({ action }) => action.type === "start_requeue" && action.number === 1,
	)!.state;
	const requeued = queueKernelTransitions(advanced).find(
		({ action }) => action.type === "requeue" && action.number === 1,
	)!.state;
	const inFlight = queueKernelTransitions(started).find(
		({ action }) => action.type === "requeue" && action.number === 1,
	)!.state;
	expect(inFlight.requeued).toContain(1);
	const recovered = queueKernelTransitions(requeued).find(
		({ action }) => action.type === "requeue" && action.number === 2,
	)!.state;
	expect(queueKernelTransitions(recovered).some(({ action }) => action.type === "pick")).toBe(true);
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
