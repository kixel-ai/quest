/**
 * The queue's pure scheduling and recovery decisions. The queue, its recovery, and the model check in
 * `test/land-model.test.ts` call these same functions, so the model cannot drift from what production decides.
 */
import { currentPreview, label } from "@kixel-ai/quest-core/promotion";

/** A configured library cannot evade the gate by deleting its preview. Also check explicit previews elsewhere. */
export function promotionDecision(versioned: boolean, body: string, main: string, stable: string, release?: string) {
	if (!versioned && !body.includes(" with latest release `")) return "allow";
	if (release === undefined) return "read-release";
	const inputs = { main, stable, release };
	return currentPreview(body, inputs)
		? "allow"
		: `missing or stale version preview. Refresh the promotion on main. Expected ${label(inputs)}`;
}

/** One pick of a PR: arming it again is another pick. */
export interface PickKey {
	number: number;
	enabledAt: string;
}

export interface QueueMachineHead {
	number: number;
	ref: string;
	from: string;
	to: string;
}

export interface RecoveryProgress {
	attempts: number;
	at: number;
}

/** What a failed candidate costs: a lone pick is the culprit, and a batch gets one intact retry before it is bisected. */
function candidateFailure(members: number, infrastructure: boolean, retried: boolean): "drop" | "retry" | "bisect" {
	if (members === 1) return "drop";
	return infrastructure && !retried ? "retry" : "bisect";
}

/** The queue's pure lifecycle state. Effects are interpreted by the async queue after this reducer returns. */
export interface QueueMachineState {
	active?: {
		members: number[];
		retried: boolean;
		landing: boolean;
		/** Whether the candidate's base push reached the remote. */
		basePushed?: boolean;
		heads?: QueueMachineHead[];
		settled?: number[];
		lostPushes?: number;
		lostStalled?: boolean;
	};
	suspects: PickKey[];
	ended?: number[];
	recovery?: RecoveryProgress;
}

export type QueueMachineEvent =
	| { type: "build"; members: number[]; retried?: boolean; lostPushes?: number; lostStalled?: boolean }
	| { type: "pass" }
	| { type: "fail"; infrastructure: boolean; suspects?: PickKey[] }
	| { type: "base_push"; reached: boolean }
	| { type: "restart"; reached: boolean }
	| { type: "head_move"; head: QueueMachineHead }
	| { type: "head_restore"; number: number }
	| { type: "settle_member"; number: number }
	| { type: "resume" }
	| { type: "abandon" }
	| { type: "lost_push"; pushes: number; stalled?: boolean }
	| { type: "lost_recovered"; pushes: number }
	| { type: "restore_refused"; number: number }
	// Recovery publication has its own bounded retry loop, shared by the watcher and its model.
	// `outage` leaves the attempt budget untouched because it is no evidence against the pull request.
	| { type: "recovery_failure"; outage: boolean; now: number; maxAttempts: number }
	| { type: "recovery_wait"; now: number; cooldown: number }
	| { type: "recovery_clear" };

interface QueueMachineEffect {
	type:
		| "retry"
		| "drop"
		| "bisect"
		| "land"
		| "restore_refused"
		| "restore"
		| "settle"
		| "recovery_retry"
		| "recovery_handback"
		| "recovery_wait";
	numbers: number[];
}

/**
 * Reduce the queue lifecycle without I/O. The production queue and its model checks share this reducer. The returned
 * effects are commands for the async interpreter to clear branches, publish candidates, or report PR outcomes.
 */
export function transitionQueue(
	state: QueueMachineState,
	event: QueueMachineEvent,
): { state: QueueMachineState; effects: QueueMachineEffect[] } {
	const next: QueueMachineState = {
		...state,
		suspects: [...state.suspects],
		ended: state.ended ? [...state.ended] : undefined,
		recovery: state.recovery && { ...state.recovery },
		active: state.active && {
			...state.active,
			members: [...state.active.members],
			heads: state.active.heads ? state.active.heads.map((head) => ({ ...head })) : undefined,
			settled: state.active.settled ? [...state.active.settled] : undefined,
		},
	};
	const effects: QueueMachineEffect[] = [];
	switch (event.type) {
		case "build":
			next.active = {
				members: [...event.members],
				retried: event.retried === true,
				landing: false,
				heads: [],
				settled: [],
				lostPushes: event.lostPushes ?? 0,
				lostStalled: event.lostStalled === true,
			};
			break;
		case "pass":
			if (!next.active) break;
			next.active.landing = true;
			next.active.basePushed = false;
			next.active.settled = [];
			effects.push({ type: "land", numbers: [...next.active.members] });
			break;
		case "base_push":
			if (next.active) next.active.basePushed = event.reached;
			break;
		case "restart":
			if (!next.active?.landing) break;
			next.active.basePushed = event.reached;
			if (event.reached) effects.push({ type: "settle", numbers: [...next.active.members] });
			else effects.push({ type: "restore", numbers: [...(next.active.heads ?? []).map((head) => head.number)] });
			break;
		case "fail": {
			if (!next.active) break;
			const members = [...next.active.members];
			const decision = candidateFailure(members.length, event.infrastructure, next.active.retried);
			if (decision === "retry") {
				next.active.retried = true;
				effects.push({ type: "retry", numbers: members });
			} else {
				next.active = undefined;
				if (decision === "drop") effects.push({ type: "drop", numbers: members });
				else {
					next.suspects = event.suspects ?? members.map((number) => ({ number, enabledAt: "" }));
					effects.push({ type: "bisect", numbers: members });
				}
			}
			break;
		}
		case "head_move":
			if (next.active && !next.active.heads?.some((head) => head.number === event.head.number))
				next.active.heads = [...(next.active.heads ?? []), { ...event.head }];
			break;
		case "head_restore":
			if (next.active) next.active.heads = next.active.heads?.filter((head) => head.number !== event.number) ?? [];
			break;
		case "settle_member":
			if (next.active?.basePushed === true && !next.active.settled?.includes(event.number))
				next.active.settled = [...(next.active.settled ?? []), event.number];
			break;
		case "resume":
			if (next.active) {
				next.active.landing = false;
				next.active.basePushed = false;
				next.active.heads = [];
				next.active.settled = [];
			}
			break;
		case "abandon":
			next.active = undefined;
			break;
		case "lost_push":
			if (next.active) {
				next.active.lostPushes = event.pushes;
				next.active.lostStalled = event.stalled === true;
			}
			break;
		case "lost_recovered":
			if (next.active) {
				next.active.lostPushes = event.pushes;
				next.active.lostStalled = false;
			}
			break;
		case "restore_refused":
			if (next.active) next.active.heads = next.active.heads?.filter((head) => head.number !== event.number) ?? [];
			next.ended = [...new Set([...(next.ended ?? []), event.number])];
			effects.push({ type: "restore_refused", numbers: [event.number] });
			break;
		case "recovery_failure": {
			const attempts = (next.recovery?.attempts ?? 0) + (event.outage ? 0 : 1);
			next.recovery = { attempts, at: event.now };
			effects.push({
				type: attempts >= event.maxAttempts ? "recovery_handback" : "recovery_retry",
				numbers: [],
			});
			break;
		}
		case "recovery_wait": {
			const at = next.recovery?.at;
			if (at !== undefined && event.now - at >= 0 && event.now - at < event.cooldown)
				effects.push({ type: "recovery_wait", numbers: [] });
			break;
		}
		case "recovery_clear":
			delete next.recovery;
			break;
	}
	return { state: next, effects };
}

/** Whether a removal's unknown head is still inside the watcher's late-push grace period. */
export function unlistedProgress(knownHead: boolean, age: number, window: number): "wait" | "handle" {
	return !knownHead && age < window ? "wait" : "handle";
}

/** The watcher's persisted unsaid-comment decisions, kept pure for restart-safe progress. */
export function unsaidProgress(
	open: boolean,
	sameHead: boolean,
	currentPick: boolean,
	samePick: boolean,
	commentFailures: number,
	commentAttempts: number,
): "drop" | "wait" | "post" {
	if (!open || !sameHead || (currentPick && !samePick)) return "drop";
	if (currentPick) return "wait";
	if (commentFailures >= commentAttempts) return "drop";
	return "post";
}

/** Cut picks at the first one that must land alone, preserving all picks ahead of it. */
export function singletons<Pick>(picks: readonly Pick[], alone: (entry: Pick) => boolean): Pick[] {
	const first = picks.findIndex(alone);
	return first === -1 ? [...picks] : picks.slice(0, Math.max(first, 1));
}

/** Whether an emptied quest README still has a child in the merged tree, requiring a batch split. */
export function emptiedSplits(
	emptied: readonly string[],
	paths: readonly string[],
	holds: (readme: string, path: string) => boolean,
): boolean {
	return emptied.some((readme) => paths.some((path) => holds(readme, path)));
}

type RemovalRecoveryDecision = "wait" | "retry" | "repair" | "handback";

/** Decide the deterministic first branch of dropped-pick recovery before any repair I/O. */
export function removalRecoveryDecision(
	conflict: boolean,
	timeoutBeforeStart: boolean,
	fault: boolean,
	transientFault: boolean,
	transientReady: boolean,
	retried: boolean,
): RemovalRecoveryDecision {
	if (conflict || (!fault && !timeoutBeforeStart)) return "repair";
	if (retried) return "handback";
	if (transientFault && !transientReady) return "wait";
	return "retry";
}

/** Job conclusions that say a timed-out workflow never reached a runner. */
const NOT_STARTED = ["queued", "waiting", "pending", "requested"] as const;

/** Whether every reported job was still waiting for a runner when the checks timed out. */
export function timedOutBeforeStart(jobs: readonly { conclusion: string }[]): boolean {
	return jobs.length > 0 && jobs.every((job) => NOT_STARTED.includes(job.conclusion as (typeof NOT_STARTED)[number]));
}

type LostPushDecision = "wait" | "retry" | "stall";

/** Decide whether a silent candidate waits, gets another push, or is held as stalled. */
export function lostPushDecision(
	silent: boolean,
	elapsed: number,
	grace: number,
	pushes: number,
	maxPushes: number,
): LostPushDecision {
	if (!silent || elapsed < grace) return "wait";
	return pushes < maxPushes ? "retry" : "stall";
}

/**
 * The suspects still `eligible`, and the picks to build next: the suspects' first half, while the other picks wait for
 * them, or every eligible pick once none is left. A suspect that landed, dropped, or left is no longer eligible, so it
 * never holds up the rest.
 */
export function nextPicks<Pick extends PickKey>(
	eligible: readonly Pick[],
	suspects: readonly PickKey[],
): { suspects: Pick[]; picks: Pick[] } {
	const left = eligible.filter((entry) =>
		suspects.some((suspect) => suspect.number === entry.number && suspect.enabledAt === entry.enabledAt),
	);
	return { suspects: left, picks: left.length > 0 ? left.slice(0, Math.ceil(left.length / 2)) : [...eligible] };
}

/** How long two PRs' runner faults on one runner pause recovery, so no dropped PR goes back to a failing runner. */
export const RUNNER_PAUSE = 30 * 60_000;

/** The last runner fault on each runner, and the pause they called, if any. */
export interface RunnerHealth {
	seen: Record<string, { number: number; event: string; at: string }>;
	/** Faults from before the last pause began never renew it. */
	paused?: { runner: string; since: string; until: string; numbers: number[]; failure: string };
}

/** A drop whose build failed on `runner` before the PR's code ran. */
export interface RunnerFault {
	runner: string;
	failure: string;
	number: number;
	event: string;
	at: string;
}

/**
 * Record `fault`, pausing when the same runner failed a different PR within {@link RUNNER_PAUSE}: one PR's fault may be
 * its own, two unrelated PRs' are the runner's. Faults may arrive in any order. Returns the pause it called, if any.
 */
export function noteFault(
	health: RunnerHealth,
	{ runner, failure, number, event, at }: RunnerFault,
	now: number,
): { health: RunnerHealth; called?: RunnerHealth["paused"] } {
	// Ephemeral runners' names are unique per job, so only recent ones are kept.
	const seen = Object.fromEntries(
		Object.entries(health.seen).filter(([, fault]) => now - Date.parse(fault.at) <= RUNNER_PAUSE),
	);
	const last = seen[runner];
	const faultAt = Date.parse(at);
	const incomingRecent = now - faultAt <= RUNNER_PAUSE;
	const samePausedRunner = health.paused?.runner === runner;
	const repeated =
		last !== undefined &&
		last.number !== number &&
		last.event !== event &&
		(!samePausedRunner ||
			(Date.parse(last.at) > Date.parse(health.paused!.since) && faultAt > Date.parse(health.paused!.since))) &&
		incomingRecent &&
		Math.abs(faultAt - Date.parse(last.at)) <= RUNNER_PAUSE;
	// An older fault noted late never hides the newer one from the next.
	if (last === undefined || Date.parse(at) >= Date.parse(last.at)) seen[runner] = { number, event, at };
	if (!repeated) return { health: { ...health, seen } };
	const paused = {
		runner,
		since: new Date(now).toISOString(),
		until: new Date(now + RUNNER_PAUSE).toISOString(),
		numbers: [last.number, number],
		failure,
	};
	return { health: { seen, paused }, called: paused };
}

/** Whether a runner pause keeps recovery from taking a drop at `now`. One already `requeuing` finishes. */
export function awaitsRunner(health: RunnerHealth, requeuing: boolean, now: number): boolean {
	const until = health.paused?.until;
	return !requeuing && until !== undefined && Date.parse(until) > now;
}
