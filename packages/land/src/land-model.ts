/**
 * A small, deterministic model of the own queue's safety transitions.
 *
 * The real queue performs Git and forge I/O around these decisions. Keeping
 * this kernel pure gives the model checker a complete state space without
 * replacing the queue's integration tests. A transition that is not valid for
 * the current phase is simply absent from {@link landModelTransitions}.
 */

export type ModelPhase = "idle" | "picking" | "building" | "landing" | "stopped";

export interface ModelPick {
	number: number;
	/** A pick with a failing head gate can never be fast-forwarded. */
	gate: "pass" | "fail";
}

export interface LandModelState {
	phase: ModelPhase;
	picks: readonly ModelPick[];
	active: readonly number[];
	landed: readonly number[];
	dropped: readonly number[];
	restoreRefused: readonly number[];
	/** Distinct setup faults, in minutes from the start of the pass. */
	setupFaults: readonly { number: number; at: number }[];
	circuitOpen: boolean;
	/** A head moved after a restore refusal, allowing a fresh review. */
	leftUnlandedCommit: readonly number[];
}

export type LandModelAction =
	| { type: "pick"; number: number }
	| { type: "build" }
	| { type: "fast_forward" }
	| { type: "complete_landing" }
	| { type: "fail_candidate" }
	| { type: "restore_refused" }
	| { type: "move_head"; number: number }
	| { type: "restore" }
	| { type: "runner_fault"; number: number; at: number }
	| { type: "dequeue"; number: number };

const unique = (numbers: readonly number[]) => [...new Set(numbers)];
const available = (state: LandModelState) =>
	state.picks.filter(
		({ number }) =>
			!state.landed.includes(number) &&
			!state.dropped.includes(number) &&
			!state.active.includes(number) &&
			!state.restoreRefused.includes(number),
	);

const next = (state: LandModelState, changes: Partial<LandModelState>): LandModelState => ({ ...state, ...changes });

/** Start with a bounded set of picks in queue order. */
export function landModelInitial(picks: readonly ModelPick[]): LandModelState {
	return {
		phase: "idle",
		picks: [...picks],
		active: [],
		landed: [],
		dropped: [],
		restoreRefused: [],
		setupFaults: [],
		circuitOpen: false,
		leftUnlandedCommit: [],
	};
}

/** Apply one valid pure queue transition. */
export function landModelStep(state: LandModelState, action: LandModelAction): LandModelState | null {
	switch (action.type) {
		case "pick":
			if (state.phase !== "idle" || state.circuitOpen || state.active.length > 0) return null;
			if (!available(state).some(({ number }) => number === action.number)) return null;
			return next(state, { phase: "picking", active: [action.number] });
		case "build":
			return state.phase === "picking" && state.active.length > 0 ? next(state, { phase: "building" }) : null;
		case "fast_forward":
			if (state.phase !== "building" || state.active.length === 0) return null;
			if (state.active.some((number) => state.picks.find((pick) => pick.number === number)?.gate !== "pass"))
				return null;
			return next(state, { phase: "landing" });
		case "complete_landing":
			if (state.phase !== "landing" || state.active.length === 0) return null;
			return next(state, {
				phase: "idle",
				landed: unique([...state.landed, ...state.active]),
				active: [],
			});
		case "fail_candidate":
			if (state.phase !== "building" || state.active.length === 0) return null;
			return next(state, {
				phase: "idle",
				dropped: unique([...state.dropped, ...state.active]),
				active: [],
			});
		case "restore_refused":
			if (state.phase !== "landing" || state.active.length === 0) return null;
			return next(state, {
				phase: "stopped",
				restoreRefused: unique([...state.restoreRefused, ...state.active]),
				active: [],
			});
		case "move_head":
			if (!state.restoreRefused.includes(action.number)) return null;
			return next(state, { leftUnlandedCommit: unique([...state.leftUnlandedCommit, action.number]) });
		case "restore":
			if (
				state.phase !== "stopped" ||
				state.restoreRefused.every((number) => !state.leftUnlandedCommit.includes(number))
			)
				return null;
			return next(state, {
				phase: "idle",
				restoreRefused: state.restoreRefused.filter((number) => !state.leftUnlandedCommit.includes(number)),
				leftUnlandedCommit: [],
			});
		case "runner_fault": {
			if (state.phase !== "building" || state.active.length !== 1 || state.circuitOpen) return null;
			const number = action.number;
			if (!state.active.includes(number) || action.at < 0) return null;
			const recent = state.setupFaults.filter((fault) => action.at - fault.at <= 30);
			const faults = recent.some((fault) => fault.number === number) ? recent : [...recent, { number, at: action.at }];
			return next(state, {
				phase: "idle",
				active: [],
				setupFaults: faults,
				circuitOpen: new Set(faults.map((fault) => fault.number)).size >= 2,
			});
		}
		case "dequeue":
			if (state.phase === "landing" || state.phase === "stopped") return null;
			if (!state.active.includes(action.number) && !available(state).some(({ number }) => number === action.number))
				return null;
			return next(state, {
				phase: "idle",
				active: state.active.filter((number) => number !== action.number),
				dropped: unique([...state.dropped, action.number]),
			});
	}
}

/** All actions that can be taken from a model state. */
export function landModelTransitions(state: LandModelState): { action: LandModelAction; state: LandModelState }[] {
	const numbers = state.picks.map(({ number }) => number);
	const actions: LandModelAction[] = [
		...numbers.map((number) => ({ type: "pick" as const, number })),
		{ type: "build" },
		{ type: "fast_forward" },
		{ type: "complete_landing" },
		{ type: "fail_candidate" },
		{ type: "restore_refused" },
		...numbers.map((number) => ({ type: "move_head" as const, number })),
		{ type: "restore" },
		...numbers.flatMap((number) => [0, 10, 31].map((at) => ({ type: "runner_fault" as const, number, at }))),
		...numbers.map((number) => ({ type: "dequeue" as const, number })),
	];
	return actions.flatMap((action) => {
		const nextState = landModelStep(state, action);
		return nextState === null ? [] : [{ action, state: nextState }];
	});
}
