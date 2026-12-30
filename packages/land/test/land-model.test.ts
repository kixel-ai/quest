import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
	type LandModelAction,
	type LandModelState,
	landModelInitial,
	landModelStep,
	landModelTransitions,
	type ModelPick,
} from "../src/land-model";

const picksArbitrary: fc.Arbitrary<ModelPick[]> = fc
	.integer({ min: 1, max: 3 })
	.chain((size) =>
		fc
			.array(fc.boolean(), { minLength: size, maxLength: size })
			.map((gates) => gates.map((pass, number) => ({ number: number + 1, gate: pass ? "pass" : "fail" }))),
	);

function reachable(initial: LandModelState): LandModelState[] {
	const queue = [initial];
	const seen = new Set<string>();
	const states: LandModelState[] = [];
	while (queue.length > 0) {
		const state = queue.shift()!;
		const key = JSON.stringify(state);
		if (seen.has(key)) continue;
		seen.add(key);
		states.push(state);
		for (const transition of landModelTransitions(state)) queue.push(transition.state);
	}
	return states;
}

test("bounded BFS never fast-forwards an un-gated pick", () => {
	fc.assert(
		fc.property(picksArbitrary, (picks) => {
			for (const state of reachable(landModelInitial(picks))) {
				if (state.phase !== "landing") continue;
				for (const number of state.landed) {
					expect(picks.find((pick) => pick.number === number)?.gate).toBe("pass");
				}
			}
		}),
		{ seed: 0, numRuns: 100 },
	);
});

test("a refused restore cannot be repaired until its branch leaves the unlanded commit", () => {
	const initial = landModelInitial([{ number: 1, gate: "pass" }]);
	const picked = landModelStep(initial, { type: "pick", number: 1 })!;
	const building = landModelStep(picked, { type: "build" })!;
	const landing = landModelStep(building, { type: "fast_forward" })!;
	const stopped = landModelStep(landing, { type: "restore_refused" })!;
	expect(landModelStep(stopped, { type: "restore" })).toBeNull();
	const moved = landModelStep(stopped, { type: "move_head", number: 1 })!;
	expect(landModelStep(moved, { type: "restore" })).toMatchObject({ phase: "idle", restoreRefused: [] });
});

test("two distinct setup faults in thirty minutes open the runner circuit", () => {
	const initial = landModelInitial([
		{ number: 1, gate: "pass" },
		{ number: 2, gate: "pass" },
	]);
	const fault = (state: LandModelState, number: number, at: number) => {
		const active = landModelStep(state, { type: "pick", number })!;
		const building = landModelStep(active, { type: "build" })!;
		return landModelStep(building, { type: "runner_fault", number, at })!;
	};
	const one = fault(initial, 1, 0);
	const two = fault(one, 2, 30);
	expect(two.circuitOpen).toBe(true);
	for (const transition of landModelTransitions(two)) expect(transition.action.type).not.toBe("pick");
});

test("invalid actions are rejected instead of mutating queue state", () => {
	const state = landModelInitial([{ number: 1, gate: "fail" }]);
	const actions: LandModelAction[] = [
		{ type: "build" },
		{ type: "fast_forward" },
		{ type: "restore_refused" },
		{ type: "move_head", number: 1 },
		{ type: "restore" },
	];
	for (const action of actions) expect(landModelStep(state, action)).toBeNull();
});
