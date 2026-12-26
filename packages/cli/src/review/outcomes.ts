// What became of each finding across rounds, sessions, and the PRs it was posted on.

import type { FindingOutcome, FindingRef } from "@kixel-ai/quest-core/reviews";
import { securityFinding } from "@kixel-ai/quest-github/review-trust";
import type { Open } from "./seats";
import type { Session, State } from "./state";
import {
	type Finding,
	type Past,
	type PostedOn,
	type ReviewResult,
	type Round,
	type Settled,
	samePull,
	sameSeat,
	seatKey,
	type Tally,
} from "./types";

/** A posted copy of a finding: the PR and round that hold it, and its place in that round from 1. */
export type Copy = PostedOn & FindingRef;

/** Where a round's finding is recorded, by its number. */
export const findingRef = (round: Round, finding: number): FindingRef => ({
	harness: round.reviewer,
	session: round.session,
	round: round.round,
	finding,
});

/** Whether two copies are one finding posted on one PR. */
export const sameFinding = (a: Copy, b: Copy) =>
	samePull(a, b) &&
	a.harness === b.harness &&
	a.session === b.session &&
	a.round === b.round &&
	a.finding === b.finding;

/** Keep the latest outcome for each finding, giving an explicit verdict priority over supersession. */
export function mergeOutcomes(pending: FindingOutcome[], newer: FindingOutcome[]): FindingOutcome[] {
	const chosen = newer.filter(
		(each) =>
			each.outcome !== "superseded" ||
			!pending.some((left) => left.outcome !== "superseded" && sameFinding(each, left)),
	);
	return [...pending.filter((left) => !chosen.some((each) => sameFinding(each, left))), ...chosen];
}

/**
 * The outcomes of the posted copies of the last run's findings, `opens`, that `round` settled: each fixed or refuted
 * one, and apart, each one it carried, which its posted copy holds only until a post stores this round. A repeated
 * round settles nothing new.
 */
export function settledOutcomes(
	opens: Open[],
	round: Round,
): { settled: FindingOutcome[]; superseded: FindingOutcome[] } {
	const settled: FindingOutcome[] = [];
	const superseded: FindingOutcome[] = [];
	if (round.unchanged) return { settled, superseded };
	for (const { number, disposition, reason } of round.earlier?.findings ?? []) {
		const { copy } = opens[number - 1]!;
		if (copy === null) continue;
		if (disposition === "open") {
			const finding = round.findings.findIndex((each) => each.carries === number) + 1;
			superseded.push({
				...copy,
				outcome: "superseded",
				reason,
				carriedTo: findingRef(round, finding),
			});
		} else settled.push({ ...copy, outcome: disposition, reason });
	}
	return { settled, superseded };
}

/** The posted copy open finding `index` of `session`'s last round stands for: its own once posted, else the one it holds. */
export function copyOf(session: Session, index: number): Copy | null {
	const { posted, last } = session;
	if (posted === undefined) return session.held?.[index] ?? null;
	return { ...posted, ...findingRef(last, index + 1) };
}

/**
 * The outcomes a run posts to PR `at`: those it settled or a failed post left, and an accepted finding's deferral, since
 * Kixel Quest stores no outcome of an accepted finding and so keeps it as left to later work, on every PR holding it.
 */
export function postedOutcomes({ outcomes, deferred, accepted }: ReviewResult, at: PostedOn): FindingOutcome[] {
	if (accepted === undefined) return outcomes;
	const deferral = (copy: Copy): FindingOutcome => ({ ...copy, outcome: "deferred", reason: accepted });
	const posted = (deferred ?? []).flatMap(({ finding, copy }): FindingOutcome[] => {
		const own = { ...at, ...finding };
		if (copy === null || sameFinding(copy, own)) return [deferral(own)];
		// The same round posted on a replaced PR is deferred there too; a carried predecessor is replaced by the round
		// this acceptance stores.
		if (copy.session === own.session && copy.round === own.round) return [deferral(own), deferral(copy)];
		return [
			deferral(own),
			{ ...copy, outcome: "superseded", carriedTo: finding, reason: "The accepted round carries it." },
		];
	});
	// A deferral an earlier unposted acceptance left goes once, as this one's.
	return mergeOutcomes(outcomes, posted);
}

/** `session` once its last round is stored on `at`, where its findings stand for themselves. */
export function storedOn(session: Session, at: PostedOn): Session {
	const { held: _, ...rest } = session;
	return { ...rest, posted: at };
}

/** Whether `past` is finding `a` settled before: the same title at the same file. */
export const same = (a: Pick<Finding, "file" | "title">) => (past: Past) =>
	past.file === a.file && past.title === a.title;

/**
 * `past` with each of `settled` that was refuted, once. A security finding stays out, since telling the other reviewer
 * not to report it would let one reviewer dismiss a threat for both.
 */
export function remembered(past: Past[], settled: Settled[]): Past[] {
	const all = [...past];
	for (const { number: _, disposition, ...finding } of settled)
		if (disposition === "refuted" && !securityFinding(finding.title) && !all.some(same(finding)))
			all.push({ ...finding, disposition });
	return all;
}

/**
 * Remove the findings `--new` drops from the tallies and settle their posted copies, including any seats the
 * new run does not fill.
 */
export function dropped(saved: State | undefined): { tallies: Tally[]; outcomes: FindingOutcome[] } {
	const tallies = (saved?.tallies ?? []).map((tally) => ({ ...tally, findings: { ...tally.findings } }));
	const outcomes: FindingOutcome[] = [];
	for (const session of saved?.sessions ?? []) {
		for (const [index, finding] of session.rounds.at(-1)!.findings.entries()) {
			const tally = tallies.find((each) => sameSeat(each, finding.raised ?? session));
			if (tally !== undefined) tally.findings[finding.severity]--;
			const copy = copyOf(session, index);
			if (copy !== null)
				outcomes.push({ ...copy, outcome: "superseded", reason: "A new review session dropped this finding." });
		}
	}
	return { tallies, outcomes };
}

/**
 * `tallies` after a run's `rounds`, the run's reviewers first. Each finding a round raises, carries, or settles counts
 * for the reviewer that raised it, once.
 */
export function tallied(tallies: Tally[], rounds: Round[]): Tally[] {
	const by = new Map(tallies.map((tally) => [seatKey(tally), { ...tally, findings: { ...tally.findings } }]));
	const raiser = (round: Round, finding: Finding): Tally => {
		const tally = by.get(seatKey(finding.raised ?? round));
		if (tally === undefined) throw new Error(`no tally holds the findings ${round.reviewer}'s round settles`);
		return tally;
	};
	const reviewed = rounds.filter((round) => !round.unchanged);
	for (const round of reviewed) {
		const own = by.get(seatKey(round)) ?? {
			reviewer: round.reviewer,
			...(round.seat && { seat: round.seat }),
			model: round.model,
			effort: round.effort,
			rounds: 0,
			findings: { high: 0, medium: 0, low: 0 },
			fixed: 0,
			refuted: 0,
		};
		own.model = round.model;
		own.effort = round.effort;
		own.session = round.session;
		own.rounds++;
		if (own.rounds === 1) {
			own.first = { high: 0, medium: 0, low: 0 };
			for (const finding of round.findings) if (!finding.raised) own.first[finding.severity]++;
		}
		by.set(seatKey(round), own);
	}
	for (const round of reviewed) {
		for (const finding of round.earlier?.findings ?? []) {
			const tally = raiser(round, finding);
			if (finding.disposition === "fixed") tally.fixed++;
			else if (finding.disposition === "refuted") tally.refuted++;
			else tally.findings[finding.severity]--;
		}
		for (const finding of round.findings) raiser(round, finding).findings[finding.severity]++;
	}
	const run = rounds.map(seatKey);
	return [
		...run.flatMap((key) => by.get(key) ?? []),
		...[...by].filter(([key]) => !run.includes(key)).map(([, tally]) => tally),
	];
}
