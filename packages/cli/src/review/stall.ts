// When a review stops converging, so its next step is the maintainer's: what `quest review` reads from the sessions this
// clone keeps, and `quest next` from the attempts Kixel Quest recorded. Nothing locks; another round can still run.

import type { ReviewAttempt, ReviewedSeat } from "@kixel-ai/quest-protocol/pr-state";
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

/** A turn's harness and round, from its `harness:session:round` ID. */
const turnOf = ({ id }: ReviewedSeat) => ({ harness: id.split(":")[0], round: Number(id.split(":").at(-1)) });

/** Whether an attempt is an acceptance, which repeats findings as open that no seat holds, and sorts last whenever it ran. */
const acceptance = ({ seats, handBack }: ReviewAttempt) =>
	!handBack && !seats.some(({ open }) => open) && seats.some(({ findings }) => findings.some(({ open }) => open));

/** Why a PR's `recorded` attempts, oldest first, stalled, or null, counting only the `latest` rounds. */
export function attemptStall(recorded: readonly ReviewAttempt[], latest = recorded.length): string | null {
	const attempts = recorded.filter((each) => !acceptance(each));
	const counted = attempts.slice(Math.max(0, attempts.length - latest));
	const streak = (seat: ReviewedSeat): number => {
		let count = 0;
		let after: ReviewedSeat | undefined;
		for (const { seats } of [...counted].reverse()) {
			const found = seats.find((each) => each.seat === seat.seat);
			if (!found?.open) break;
			// A new session, as `--new` starts, numbers its rounds from 1 again.
			if (after && (turnOf(found).harness !== turnOf(after).harness || turnOf(found).round >= turnOf(after).round))
				break;
			count++;
			after = found;
		}
		return count;
	};
	const seats = counted.at(-1)?.seats ?? [];
	const findingsOf = (from: readonly ReviewAttempt[]) => from.flatMap((each) => each.seats.flatMap((s) => s.findings));
	const carriedInto = (from: readonly ReviewAttempt[], { turn, finding }: { turn: string; finding: number }) =>
		findingsOf(from).find(({ carriedTo }) => carriedTo === `${turn}#${finding}`);
	const carried = seats
		.flatMap(({ findings }) => findings)
		.some((finding) => {
			const previous = finding.open ? carriedInto(counted, finding) : undefined;
			return previous !== undefined && carriedInto(attempts, previous) !== undefined;
		});
	return reason(Math.max(0, ...seats.map(streak)), carried);
}
