// When a review stops converging, so its next step is the maintainer's. One reducer answers for what `quest review` reads
// from the log this clone keeps and for what `quest next` reads from the attempts Kixel Quest recorded. Nothing locks;
// another round can still run.

import type { FindingRef } from "@kixel-ai/quest-core/reviews";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { findingRef } from "./outcomes";
import type { Open } from "./seats";
import type { Round } from "./types";

/** Consecutive rounds with open findings that stall a review, by maintainer decision (2026-12-25). */
const STALL_ROUNDS = 3;

/** A turn's name, as Kixel Quest gives it. */
export const turnOf = ({ harness, session, round }: Pick<FindingRef, "harness" | "session" | "round">) =>
	`${harness}:${session}:${round}`;

/** A finding's name: its turn, and its place there from 1. */
export const findingId = (ref: FindingRef) => `${turnOf(ref)}#${ref.finding}`;

/** One thing that happened to a PR's review. */
export type Attempt =
	| Reviewed
	/** An acceptance, which answers every round before it, and what they carried. */
	| { kind: "accept" }
	/** A replay, a repeated upload, or a run nothing orders yet, which is no new round. */
	| { kind: "replay" };

/** A run some reviewer made. */
interface Reviewed {
	kind: "review";
	/** When it finished, in epoch ms; absent when another host recorded it. */
	at?: number;
	/** Whether any seat left a finding open. */
	open: boolean;
	/** Its findings by {@link findingId}, each with the earlier one it `carries`. */
	findings: { id: string; open: boolean; carries?: string }[];
}

/** The unbroken run of reviews that left findings open, oldest first, since the last pass or acceptance. */
export type Streak = readonly Reviewed[];

/** The streak after `attempt`. */
export function extend(streak: Streak, attempt: Attempt): Streak {
	if (attempt.kind === "replay") return streak;
	return attempt.kind === "review" && attempt.open ? [...streak, attempt] : [];
}

/**
 * Why a review stalled, or null while it has not: too many rounds in a row with findings open, or one finding carried
 * twice. Only the `latest` rounds count, as those since a writer last answered, though the finding may have been raised before.
 */
export function stalled(streak: Streak, latest = streak.length): string | null {
	const counted = latest > 0 ? streak.slice(-latest) : [];
	const named = (from: Streak) => new Map(from.flatMap(({ findings }) => findings).map((each) => [each.id, each]));
	const [all, recent] = [named(streak), named(counted)];
	const carried = counted.at(-1)?.findings.some(({ open, carries }) => {
		const before = open && carries !== undefined ? recent.get(carries)?.carries : undefined;
		return before !== undefined && all.has(before);
	});
	if (carried) return "a finding stayed open through 2 more rounds";
	return counted.length >= STALL_ROUNDS ? `findings stayed open for ${counted.length} rounds in a row` : null;
}

/** A finished run of `rounds`, whose carried findings `named` finds among the run's earlier `opens`. */
export function reviewed(
	rounds: readonly Round[],
	opens: readonly Open[],
	named: (open: Open) => string | undefined,
	at?: number,
): Reviewed {
	const findings = rounds.flatMap((round) =>
		round.findings.map(({ carries }, index) => {
			const before = carries === undefined ? undefined : named(opens[carries - 1]!);
			return { id: findingId(findingRef(round, index + 1)), open: true, ...(before && { carries: before }) };
		}),
	);
	return { kind: "review", ...(at !== undefined && { at }), open: findings.length > 0, findings };
}

/** Whether a recorded run is an acceptance, which repeats the accepted round's turns and findings with no seat holding them. */
export const acceptance = ({ seats, handBack }: ReviewAttempt) =>
	!handBack && !seats.some(({ open }) => open) && seats.some(({ findings }) => findings.some(({ open }) => open));

/** What each of a PR's `recorded` runs, oldest first, was. */
export function recordedAttempts(recorded: readonly ReviewAttempt[]): Attempt[] {
	const carries = new Map<string, string>();
	for (const { seats } of recorded)
		for (const { turn, finding, carriedTo } of seats.flatMap(({ findings }) => findings))
			if (carriedTo !== null && !carries.has(carriedTo)) carries.set(carriedTo, `${turn}#${finding}`);
	// A retried post records its run again, under the same turns. An acceptance has those of the round it accepts.
	const seen = new Set<string>();
	return recorded.map((each): Attempt => {
		const accepted = acceptance(each);
		const key = [accepted, ...each.seats.map(({ id }) => id).sort()].join("\0");
		// A server too old to say what it ordered sorts an acceptance last, wherever it ran.
		if (each.ordered === false || (accepted && each.ordered !== true) || seen.has(key)) return { kind: "replay" };
		seen.add(key);
		if (accepted) return { kind: "accept" };
		const findings = each.seats.flatMap((seat) =>
			seat.findings.map(({ turn, finding, open }) => {
				const id = `${turn}#${finding}`;
				const before = carries.get(id);
				return { id, open, ...(before !== undefined && { carries: before }) };
			}),
		);
		return { kind: "review", open: each.seats.some(({ open }) => open), findings };
	});
}

/** Why a PR's `recorded` runs, oldest first, stalled, counting only the `latest` rounds, or null. */
export const recordedStall = (recorded: readonly ReviewAttempt[], latest?: number): string | null =>
	stalled(recordedAttempts(recorded).reduce(extend, []), latest);
