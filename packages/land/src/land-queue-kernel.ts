/**
 * The queue's pure scheduling and recovery decisions. The queue, its recovery, and the model check in
 * `test/land-model.test.ts` call these same functions, so the model cannot drift from what production decides.
 */

/** One pick of a PR: arming it again is another pick. */
export interface PickKey {
	number: number;
	enabledAt: string;
}

/** What a failed candidate costs: a lone pick is the culprit, and a batch gets one intact retry before it is bisected. */
export function candidateFailure(
	members: number,
	infrastructure: boolean,
	retried: boolean,
): "drop" | "retry" | "bisect" {
	if (members === 1) return "drop";
	return infrastructure && !retried ? "retry" : "bisect";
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
	const repeated =
		last !== undefined &&
		last.number !== number &&
		last.event !== event &&
		(health.paused === undefined || Date.parse(at) > Date.parse(health.paused.since)) &&
		Math.abs(Date.parse(at) - Date.parse(last.at)) <= RUNNER_PAUSE;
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
