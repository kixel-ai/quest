/**
 * Pure queue lifecycle transitions shared by the own queue and its model checks.
 * The model keeps one record per PR, so restore refusals eject only that PR and
 * never stop the other picks from being rebuilt.
 */
export interface QueueKernelPick {
	number: number;
	gate: "pass" | "fail";
}

export interface QueueKernelState {
	phase: "idle" | "picking" | "building" | "landing";
	picks: readonly QueueKernelPick[];
	active: readonly number[];
	/** Members left to bisect after a failed batch. */
	suspects?: readonly number[];
	landed: readonly number[];
	dropped: readonly number[];
	handedBack: readonly number[];
	recoverable: readonly number[];
	dequeued: readonly number[];
	restoreRefused: readonly number[];
	requeued: readonly number[];
	movedHeads: readonly number[];
	faults: readonly { runner: string; number: number; at: number; event?: string }[];
	pausedUntil: number | null;
	now: number;
}

export type QueueKernelAction =
	| { type: "pick"; numbers: readonly number[] }
	| { type: "build" }
	| { type: "fast_forward" }
	| { type: "complete_landing" }
	| { type: "fail_candidate"; infrastructure?: boolean; retried?: boolean }
	| { type: "restore_refused"; number: number }
	| { type: "move_head"; number: number }
	| { type: "restore"; number: number }
	| { type: "dequeue"; number: number }
	| { type: "requeue"; number: number }
	| { type: "runner_fault"; runner: string; number: number; at: number; event?: string; eventAt?: number }
	| { type: "advance"; at: number };

export type QueueKernelFailure = "drop" | "retry" | "bisect";

/** The pure failure policy shared by Queue.fail and its bounded model check. */
export const queueKernelFailure = (members: number, infrastructure: boolean, retried: boolean): QueueKernelFailure =>
	members <= 1 ? "drop" : infrastructure && !retried ? "retry" : "bisect";

/** Restore refusal ejects only the refused member and lets the remaining batch rebuild. */
export const queueKernelRestoreRefusal = (members: readonly number[], refused: number) => ({
	ejected: refused,
	remaining: members.filter((number) => number !== refused),
});

const kernelUnique = (numbers: readonly number[]) => [...new Set(numbers)];
const kernelNext = (state: QueueKernelState, changes: Partial<QueueKernelState>): QueueKernelState => ({
	...state,
	...changes,
});
const kernelAvailable = (state: QueueKernelState) =>
	state.picks.filter(
		({ number }) =>
			(state.suspects === undefined || state.suspects.length === 0 || state.suspects.includes(number)) &&
			!state.landed.includes(number) &&
			!state.dropped.includes(number) &&
			!state.dequeued.includes(number) &&
			!state.active.includes(number) &&
			!state.restoreRefused.includes(number),
	);

export const queueKernelInitial = (picks: readonly QueueKernelPick[]): QueueKernelState => ({
	phase: "idle",
	picks: [...picks],
	active: [],
	suspects: [],
	landed: [],
	dropped: [],
	handedBack: [],
	recoverable: [],
	dequeued: [],
	restoreRefused: [],
	requeued: [],
	movedHeads: [],
	faults: [],
	pausedUntil: null,
	now: 0,
});

/** One valid transition in the real queue's candidate lifecycle. */
export function queueKernelStep(state: QueueKernelState, action: QueueKernelAction): QueueKernelState | null {
	switch (action.type) {
		case "advance":
			return action.at < state.now ? null : kernelNext(state, { now: action.at });
		case "pick":
			if (state.phase !== "idle") return null;
			if (
				action.numbers.length === 0 ||
				action.numbers.length > 2 ||
				action.numbers.some((number) => !kernelAvailable(state).some((pick) => pick.number === number))
			)
				return null;
			return kernelNext(state, {
				phase: "picking",
				active: [...action.numbers],
				requeued: state.requeued.filter((number) => !action.numbers.includes(number)),
			});
		case "build":
			return state.phase === "picking" && state.active.length > 0 ? kernelNext(state, { phase: "building" }) : null;
		case "fast_forward":
			if (
				state.phase !== "building" ||
				state.active.length === 0 ||
				state.active.some((number) => state.picks.find((pick) => pick.number === number)?.gate !== "pass")
			)
				return null;
			return kernelNext(state, { phase: "landing" });
		case "complete_landing":
			if (state.phase !== "landing" || state.active.length === 0) return null;
			return kernelNext(state, { phase: "idle", active: [], landed: kernelUnique([...state.landed, ...state.active]) });
		case "fail_candidate": {
			if (state.phase !== "building" || state.active.length === 0) return null;
			const decision = queueKernelFailure(state.active.length, action.infrastructure ?? false, action.retried ?? false);
			if (decision === "retry")
				return kernelNext(state, {
					phase: "idle",
					active: [],
					requeued: kernelUnique([...state.requeued, ...state.active]),
				});
			if (decision === "bisect")
				return kernelNext(state, {
					phase: "idle",
					active: [],
					suspects: [...state.active],
				});
			return kernelNext(state, {
				phase: "idle",
				active: [],
				dropped: kernelUnique([...state.dropped, ...state.active]),
				handedBack: kernelUnique([...state.handedBack, ...state.active]),
			});
		}
		case "restore_refused":
			if (state.phase !== "landing" || !state.active.includes(action.number)) return null;
			return kernelNext(state, {
				phase: "idle",
				active: [],
				restoreRefused: kernelUnique([...state.restoreRefused, action.number]),
			});
		case "move_head":
			if (!state.restoreRefused.includes(action.number)) return null;
			return kernelNext(state, { movedHeads: kernelUnique([...state.movedHeads, action.number]) });
		case "restore":
			if (!state.restoreRefused.includes(action.number) || !state.movedHeads.includes(action.number)) return null;
			return kernelNext(state, {
				restoreRefused: state.restoreRefused.filter((number) => number !== action.number),
				dropped: state.dropped.filter((number) => number !== action.number),
				movedHeads: state.movedHeads.filter((number) => number !== action.number),
				requeued: kernelUnique([...state.requeued, action.number]),
			});
		case "requeue":
			if (
				state.landed.includes(action.number) ||
				state.restoreRefused.includes(action.number) ||
				!state.dropped.includes(action.number)
			)
				return null;
			return kernelNext(state, {
				dropped: state.dropped.filter((number) => number !== action.number),
				recoverable: state.recoverable.filter((number) => number !== action.number),
				requeued: kernelUnique([...state.requeued, action.number]),
			});
		case "dequeue": {
			if (state.phase === "landing") return null;
			if (
				!state.active.includes(action.number) &&
				!kernelAvailable(state).some((pick) => pick.number === action.number)
			)
				return null;
			const active = state.active.filter((number) => number !== action.number);
			return kernelNext(state, {
				phase: active.length === 0 ? "idle" : state.phase,
				active,
				dequeued: kernelUnique([...state.dequeued, action.number]),
			});
		}
		case "runner_fault": {
			if (state.phase !== "building" || !state.active.includes(action.number) || action.at < state.now) return null;
			const faultAt = action.eventAt ?? action.at;
			const recent = state.faults.filter((fault) => Math.abs(faultAt - fault.at) <= 30);
			const previous = recent.find(
				(fault) =>
					fault.runner === action.runner &&
					fault.number !== action.number &&
					(action.eventAt === undefined || state.pausedUntil === null || action.eventAt > state.pausedUntil - 30) &&
					(fault.event === undefined || action.event === undefined || fault.event !== action.event),
			);
			return kernelNext(state, {
				now: action.at,
				phase: "idle",
				active: [],
				dropped: kernelUnique([...state.dropped, action.number]),
				recoverable: kernelUnique([...state.recoverable, action.number]),
				faults: [
					...recent.filter((fault) => !(fault.runner === action.runner && fault.number === action.number)),
					{
						runner: action.runner,
						number: action.number,
						at: faultAt,
						...(action.event ? { event: action.event } : {}),
					},
				],
				pausedUntil:
					previous !== undefined && (state.pausedUntil === null || action.at > state.pausedUntil - 30)
						? action.at + 30
						: state.pausedUntil,
			});
		}
	}
}

export function queueKernelTransitions(
	state: QueueKernelState,
): { action: QueueKernelAction; state: QueueKernelState }[] {
	const numbers = state.picks.map(({ number }) => number);
	const actions: QueueKernelAction[] = [
		...numbers.map((number) => ({ type: "pick" as const, numbers: [number] })),
		...numbers.flatMap((number) =>
			numbers.filter((other) => other > number).map((other) => ({ type: "pick" as const, numbers: [number, other] })),
		),
		{ type: "build" },
		{ type: "fast_forward" },
		{ type: "complete_landing" },
		{ type: "fail_candidate" },
		{ type: "fail_candidate", infrastructure: true, retried: false },
		{ type: "fail_candidate", infrastructure: true, retried: true },
		...numbers.map((number) => ({ type: "restore_refused" as const, number })),
		...numbers.map((number) => ({ type: "move_head" as const, number })),
		...numbers.map((number) => ({ type: "restore" as const, number })),
		...numbers.map((number) => ({ type: "dequeue" as const, number })),
		...numbers.map((number) => ({ type: "requeue" as const, number })),
		...numbers.flatMap((number) =>
			[0, 10, 31].flatMap((at) =>
				["runner-a", "runner-b"].map((runner) => ({ type: "runner_fault" as const, runner, number, at })),
			),
		),
		...numbers.map((number) => ({ type: "advance" as const, at: number * 31 })),
	];
	return actions.flatMap((action) => {
		const next = queueKernelStep(state, action);
		return next === null ? [] : [{ action, state: next }];
	});
}
