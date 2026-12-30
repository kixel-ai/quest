// When a review stops converging, so its next step is the maintainer's: what `quest review` reads from the sessions this
// clone keeps, and `quest next` from the attempts Kixel Quest recorded. Nothing locks; another round can still run.

import type { ReviewAttempt, ReviewedFinding } from "@kixel-ai/quest-protocol/pr-state";
import type { Open, Seated } from "./seats";

/** Consecutive rounds with open findings that stall a review, by maintainer decision (2026-12-25). */
const STALL_ROUNDS = 3;

/** Why a review stalled, or null while it has not: a seat's `rounds` in a row with findings open, or one `carried` twice. */
function reason(rounds: number, carried: boolean): string | null {
	if (rounds >= STALL_ROUNDS) return `findings stayed open for ${rounds} rounds in a row`;
	return carried ? "a finding stayed open through 2 more rounds" : null;
}

/**
 * Why the run that finished `done` stalled, or null, counting only rounds finished after `since`, the epoch ms of the
 * maintainer's last answer: a comment by an account with write access, or an acceptance. `opens` are the findings the run
 * set out to settle; one another host's run left open has no local time to count.
 */
export function sessionStall(done: readonly Seated[], opens: readonly Open[], since: number): string | null {
	const streaks = done.map(({ session }) => {
		const latest = [...session.rounds].reverse();
		const broken = latest.findIndex(({ findings, at }) => findings.length === 0 || !(at > since));
		return broken === -1 ? latest.length : broken;
	});
	const carried = done.some(({ round }) =>
		round.findings.some(({ carries }) => {
			if (carries === undefined) return false;
			const { finding, at } = opens[carries - 1]!;
			return finding.carries !== undefined && at !== undefined && at > since;
		}),
	);
	return reason(Math.max(0, ...streaks), carried);
}

/** Whether an attempt is an acceptance, which repeats findings as open that no seat holds, and sorts last whenever it ran. */
const acceptance = ({ seats, handBack }: ReviewAttempt) =>
	!handBack && !seats.some(({ open }) => open) && seats.some(({ findings }) => findings.some(({ open }) => open));

/** Convert a finished local run to the wire-shaped attempt used for PR-level stall counting. */
export function streakStall(rounds: number): string | null {
	return reason(rounds, false);
}

export function linkCarried(
	recorded: readonly ReviewAttempt[],
	done: readonly Seated[],
	opens: readonly Open[],
): ReviewAttempt[] {
	const edges = new Map<string, string>();
	for (const { round } of done) {
		const target = `${round.reviewer}:${round.session}:${round.round}`;
		for (const [index, finding] of round.findings.entries()) {
			if (finding.carries === undefined) continue;
			const copy = opens[finding.carries - 1]?.copy;
			if (copy !== null && copy !== undefined)
				edges.set(`${copy.harness}:${copy.session}:${copy.round}#${copy.finding}`, `${target}#${index + 1}`);
		}
	}
	return recorded.map((attempt) => ({
		...attempt,
		seats: attempt.seats.map((seat) => ({
			...seat,
			findings: seat.findings.map((finding) => ({
				...finding,
				...(edges.has(`${finding.turn}#${finding.finding}`) && {
					carriedTo: edges.get(`${finding.turn}#${finding.finding}`)!,
				}),
			})),
		})),
	}));
}

export function localAttempt(done: readonly Seated[]): ReviewAttempt {
	return {
		level: done[0]?.round.size ?? null,
		handBack: false,
		ordered: true,
		seats: done.map(({ round }) => {
			const id = `${round.reviewer}:${round.session}:${round.round}`;
			const findings: ReviewedFinding[] = round.findings.map((finding, index) => ({
				turn: id,
				finding: index + 1,
				severity: finding.severity,
				file: finding.file,
				line: finding.line,
				title: finding.title,
				body: finding.body,
				open: true,
				outcome: null,
				reason: null,
				carriedTo: null,
			}));
			return { id, seat: round.seat ?? "pick", score: round.score, open: findings.length > 0, findings };
		}),
	};
}
/** Why a PR's `recorded` attempts, oldest first, stalled, or null, counting only the `latest` rounds. */
export function attemptStall(recorded: readonly ReviewAttempt[], latest = recorded.length): string | null {
	// Unordered rows are replayed or still waiting for their status. They cannot establish either a pass or a failure.
	// A status retry can upload the same run twice, so collapse rows by the set of turns they contain first.
	const unique = new Map<string, ReviewAttempt>();
	for (const each of recorded) {
		if (each.ordered === false) continue;
		const key = [...each.seats.map(({ id }) => id)].sort().join("\0");
		if (!unique.has(key)) unique.set(key, each);
	}
	const attempts = [...unique.values()].filter((each) => !acceptance(each) || each.ordered === true);
	const counted = attempts.slice(Math.max(0, attempts.length - latest));
	let rounds = 0;
	for (const each of [...counted].reverse()) {
		if (!each.seats.some(({ open }) => open)) break;
		rounds++;
	}
	const findingsOf = (from: readonly ReviewAttempt[]) => from.flatMap((each) => each.seats.flatMap((s) => s.findings));
	const carriedInto = (from: readonly ReviewAttempt[], { turn, finding }: { turn: string; finding: number }) =>
		findingsOf(from).find(({ carriedTo }) => carriedTo === `${turn}#${finding}`);
	const seats = counted.at(-1)?.seats ?? [];
	const carried = seats
		.flatMap(({ findings }) => findings)
		.some((finding) => {
			if (!finding.open) return false;
			const previous = carriedInto(attempts, finding);
			const inWindow =
				previous !== undefined &&
				counted.some(({ seats }) =>
					seats.some(({ findings }) =>
						findings.some((each) => each.turn === previous.turn && each.finding === previous.finding),
					),
				);
			return inWindow && carriedInto(attempts, previous) !== undefined;
		});
	return carried ? reason(0, true) : reason(rounds, false);
}
