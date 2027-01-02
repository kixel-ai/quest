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

/** A PR's head branch moved during landing, with its bounded restore-refusal count. */
export interface QueueMachineHead {
	number: number;
	ref: string;
	from: string;
	to: string;
	/** GitHub's refusals of putting it back by a rule or permission, never an outage, and when the last counted was. */
	refused?: { count: number; at: number };
}

/** A landing in progress: settled members, whether the base push reached the remote, and moved head branches. */
export interface QueueLandingState {
	settled: number[];
	/** Whether the candidate base push reached the remote, persisted for crash-safe reducer replay. */
	basePushed?: boolean;
	/**
	 * Same-repository head branches recorded before their push to the member's landed commit, as GitHub marks a PR
	 * merged only when the base push brings in the head it already has. Restored, by lease, if the base never moves.
	 */
	heads: QueueMachineHead[];
}

/** Active candidate lifecycle fields owned by the pure queue kernel (matching `queue.json` directly). */
export interface QueueActiveState<M = number> {
	members: M[];
	/** Whether it was already pushed again, intact, after its runner or other infrastructure failed it. */
	infraRetried?: true;
	/** First observation of a transient infrastructure failure, so its cooldown survives a restart. */
	transient?: { at: number };
	/**
	 * Pushes of this candidate GitHub Actions started no workflow run for, which the queue pushed again; `stalled`
	 * once it stopped retrying and reported the stall.
	 */
	lost?: { pushes: number; stalled: boolean };
	/** Record progress before the fast-forward, so a restart can finish the landing. */
	landing?: QueueLandingState;
}

/** The queue's pure lifecycle state. `QueueState` extends this directly so no shadow-reducer adapter is needed. */
export interface QueueMachineState<A extends QueueActiveState<unknown> = QueueActiveState<number>> {
	active?: A;
	suspects: PickKey[];
	/** Members quarantined during the active candidate, retained across a restore restart until abandoned or re-armed. */
	ended?: PickKey[];
}

export type QueueMachineEvent<A extends QueueActiveState<unknown> = QueueActiveState<number>> =
	| { type: "build"; active: A }
	| { type: "pass" }
	| { type: "fail"; infrastructure: boolean; transient?: boolean; now?: number; cooldown?: number }
	| { type: "base_push"; reached: boolean }
	| { type: "restart"; reached: boolean }
	| { type: "head_move"; head: QueueMachineHead }
	| { type: "head_restore"; number: number }
	| { type: "settle_member"; number: number }
	| { type: "resume" }
	| { type: "abandon" }
	| { type: "lost_push"; pushes: number; stalled?: boolean }
	| { type: "lost_recovered"; pushes: number; started?: string }
	| { type: "restore_refusal"; number: number; now: number; cooldown: number; maxAttempts: number }
	| { type: "restore_refused"; pick: PickKey }
	| { type: "reconcile_ended"; entries: readonly PickKey[] }
	| { type: "prune_suspects"; eligible: readonly PickKey[] }
	| { type: "drop_suspects"; numbers?: readonly number[] };

export type QueueMachineEffect =
	| { type: "wait_transient"; numbers: number[] }
	| { type: "retry"; numbers: number[] }
	| { type: "drop"; numbers: number[] }
	| { type: "bisect"; numbers: number[] }
	| { type: "land"; numbers: number[] }
	| { type: "restore"; numbers: number[] }
	| { type: "settle"; numbers: number[] }
	| { type: "quarantine"; numbers: number[] }
	| { type: "restore_refused"; numbers: number[] }
	| { type: "clear_candidate" };

/** Whether two picks refer to the same PR arming. */
export const samePick = (a: PickKey, b: PickKey): boolean => a.number === b.number && a.enabledAt === b.enabledAt;

/** Whether a previous refusal/failure at `at` is still inside its `cooldown` window at `now`. */
const inCooldown = (at: number | undefined, now: number, cooldown: number): boolean =>
	at !== undefined && now - at >= 0 && now - at < cooldown;

/** Compile-time and runtime exhaustiveness guard for kernel effect interpreters. */
export function unexpectedEffect(effect: never): never {
	throw new Error(`unexpected queue kernel effect: ${JSON.stringify(effect)}`);
}

/** What a failed candidate costs: a lone pick is the culprit, and a batch gets one intact retry before it is bisected. */
function candidateFailure(members: number, infrastructure: boolean, retried: boolean): "drop" | "retry" | "bisect" {
	if (members === 1) return "drop";
	return infrastructure && !retried ? "retry" : "bisect";
}

const defaultPick = (member: unknown): PickKey => ({ number: member as number, enabledAt: "" });

/**
 * Reduce the queue lifecycle without I/O. The production queue and its model checks share this reducer directly over
 * the persisted state shape. Returned effects are commands for the exhaustive async interpreter in `land-queue.ts`.
 */
export function transitionQueue<A extends QueueActiveState<unknown>>(
	state: QueueMachineState<A>,
	event: QueueMachineEvent<A>,
	pickOf: (member: A["members"][number]) => PickKey = defaultPick,
): { state: QueueMachineState<A & QueueActiveState<A["members"][number]>>; effects: QueueMachineEffect[] } {
	const cloneLanding = (landing: QueueLandingState): QueueLandingState => ({
		...landing,
		settled: [...landing.settled],
		heads: landing.heads.map((head) => ({ ...head, ...(head.refused ? { refused: { ...head.refused } } : {}) })),
	});
	const next: QueueMachineState<A & QueueActiveState<A["members"][number]>> = {
		...state,
		suspects: [...state.suspects],
		...(state.ended ? { ended: [...state.ended] } : {}),
		active: state.active && {
			...(state.active as A & QueueActiveState<A["members"][number]>),
			members: [...state.active.members],
			...(state.active.lost ? { lost: { ...state.active.lost } } : {}),
			...(state.active.transient ? { transient: { ...state.active.transient } } : {}),
			...(state.active.landing ? { landing: cloneLanding(state.active.landing) } : {}),
		},
	};
	const effects: QueueMachineEffect[] = [];
	const memberNumbers = (active: A) => active.members.map((member) => pickOf(member).number);

	switch (event.type) {
		case "build":
			next.active = {
				...(event.active as A & QueueActiveState<A["members"][number]>),
				members: [...event.active.members],
			};
			break;
		case "pass":
			if (!next.active) break;
			next.active.landing = { settled: [], basePushed: false, heads: [] };
			effects.push({ type: "land", numbers: memberNumbers(next.active) });
			break;
		case "base_push":
		case "restart":
			if (!next.active?.landing) break;
			next.active.landing.basePushed = event.reached;
			effects.push(
				event.reached
					? { type: "settle", numbers: memberNumbers(next.active) }
					: { type: "restore", numbers: next.active.landing.heads.map((head) => head.number) },
			);
			break;
		case "fail": {
			if (!next.active) break;
			const numbers = memberNumbers(next.active);
			const canRetry = numbers.length > 1 && next.active.infraRetried !== true;
			if (event.transient && canRetry && event.now !== undefined && event.cooldown !== undefined) {
				const at = next.active.transient?.at ?? event.now;
				next.active.transient = { at };
				if (event.now - at < event.cooldown) {
					effects.push({ type: "wait_transient", numbers });
					break;
				}
			}
			const decision = candidateFailure(numbers.length, event.infrastructure, next.active.infraRetried === true);
			if (decision === "retry") {
				next.active.infraRetried = true;
				delete next.active.transient;
				delete next.active.lost;
				effects.push({ type: "retry", numbers });
			} else {
				const picks = next.active.members.map(pickOf);
				next.active = undefined;
				delete next.ended;
				if (decision === "drop") {
					effects.push({ type: "drop", numbers });
				} else {
					next.suspects = picks;
					effects.push({ type: "bisect", numbers });
				}
			}
			break;
		}
		case "head_move":
			if (next.active?.landing && !next.active.landing.heads.some((head) => head.number === event.head.number))
				next.active.landing.heads.push({ ...event.head });
			break;
		case "head_restore":
			if (next.active?.landing)
				next.active.landing.heads = next.active.landing.heads.filter((head) => head.number !== event.number);
			break;
		case "settle_member":
			if (next.active?.landing?.basePushed === true && !next.active.landing.settled.includes(event.number))
				next.active.landing.settled.push(event.number);
			break;
		case "resume":
			if (next.active) delete next.active.landing;
			break;
		case "abandon":
			next.active = undefined;
			delete next.ended;
			effects.push({ type: "clear_candidate" });
			break;
		case "lost_push":
			if (next.active) next.active.lost = { pushes: event.pushes, stalled: event.stalled === true };
			break;
		case "lost_recovered":
			if (next.active) {
				next.active.lost = { pushes: event.pushes, stalled: false };
				if (event.started !== undefined && "started" in next.active)
					(next.active as A & { started: string }).started = event.started;
			}
			break;
		case "restore_refusal": {
			const head = next.active?.landing?.heads.find((item) => item.number === event.number);
			if (!head) break;
			if (!inCooldown(head.refused?.at, event.now, event.cooldown))
				head.refused = { count: (head.refused?.count ?? 0) + 1, at: event.now };
			if ((head.refused?.count ?? 0) >= event.maxAttempts) effects.push({ type: "quarantine", numbers: [head.number] });
			break;
		}
		case "restore_refused": {
			if (next.active?.landing)
				next.active.landing.heads = next.active.landing.heads.filter((head) => head.number !== event.pick.number);
			const ended = next.ended ?? [];
			if (!ended.some((pick) => samePick(pick, event.pick))) ended.push(event.pick);
			next.ended = ended;
			effects.push({ type: "restore_refused", numbers: [event.pick.number] });
			break;
		}
		case "reconcile_ended": {
			if (!next.ended?.length) break;
			const current = new Map(event.entries.map(({ number, enabledAt }) => [number, enabledAt]));
			next.ended = next.ended.filter(
				(pick) => !current.has(pick.number) || current.get(pick.number) === pick.enabledAt,
			);
			break;
		}
		case "prune_suspects":
			next.suspects = nextPicks(event.eligible, next.suspects).suspects.map(({ number, enabledAt }) => ({
				number,
				enabledAt,
			}));
			break;
		case "drop_suspects": {
			if (!event.numbers) {
				next.suspects = [];
				break;
			}
			const dropped = new Set(event.numbers);
			next.suspects = next.suspects.filter((suspect) => !dropped.has(suspect.number));
			break;
		}
	}
	return { state: next, effects };
}

/** Per-PR bounded retry progress, shared by recovery, drop/unsaid notices, supersede cleanup, and the model check. */
export interface RecoveryProgress {
	attempts: number;
	at: number;
}

export type RecoveryEvent =
	// `outage` leaves the attempt budget untouched because it is no evidence against the pull request.
	| { type: "failure"; outage: boolean; now: number; maxAttempts: number }
	| { type: "wait"; now: number; cooldown: number }
	| { type: "clear" };

export type RecoveryEffect = { type: "retry" } | { type: "handback" } | { type: "wait" };

/** Pure per-PR recovery retry and cooldown kernel, independent of queue-wide state. */
export function transitionRecovery(
	state: RecoveryProgress | undefined,
	event: RecoveryEvent,
): { state: RecoveryProgress | undefined; effect?: RecoveryEffect } {
	switch (event.type) {
		case "failure": {
			const attempts = (state?.attempts ?? 0) + (event.outage ? 0 : 1);
			return {
				state: { attempts, at: event.now },
				effect: { type: attempts >= event.maxAttempts ? "handback" : "retry" },
			};
		}
		case "wait":
			return inCooldown(state?.at, event.now, event.cooldown) ? { state, effect: { type: "wait" } } : { state };
		case "clear":
			return { state: undefined };
	}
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
	const left = eligible.filter((entry) => suspects.some((suspect) => samePick(suspect, entry)));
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
