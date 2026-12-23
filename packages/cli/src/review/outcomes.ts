// What became of each finding across rounds, sessions, and the PRs it was posted on.

import type { FindingOutcome, FindingRef } from "@kixel-ai/quest-core";
import { findingKey, type PastFinding } from "./progress";
import type { Open } from "./seats";
import { type Session, type State, samePull } from "./state";
import { openIndexed } from "./tiebreak";
import {
	type Finding,
	type Past,
	type PostedOn,
	type Round,
	type Settled,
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
		const { session, index } = opens[number - 1]!;
		const copy = copyOf(session, index);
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

/** A round's own turn, which no other round shares. */
export const turnOf = (round: Round) => `${round.reviewer}:${round.session}:${round.round}`;

/** `round`'s findings as the PR's run history keeps them. */
export const pastFindings = (round: Round): PastFinding[] =>
	round.findings.map(({ severity, file, line, title, body }, i) => {
		const ruling = round.closed?.find((each) => each.finding === i + 1);
		return {
			turn: turnOf(round),
			finding: i + 1,
			...{ severity, file, line, title, body },
			open: ruling === undefined,
			outcome: ruling ? "refuted" : null,
			reason: ruling?.reason ?? null,
			carriedTo: null,
		};
	});

/** What `round` made of each of the last run's open findings it settled, posted or not. */
export function answeredBy(opens: Open[], round: Round) {
	if (round.unchanged) return [];
	return (round.earlier?.findings ?? []).map(({ number, disposition, reason }) => {
		const { session, index } = opens[number - 1]!;
		const next = round.findings.findIndex((each) => each.carries === number) + 1;
		return {
			turn: turnOf(session.last),
			finding: rawIndex(session, index) + 1,
			outcome: disposition === "open" ? ("superseded" as const) : disposition,
			reason,
			carriedTo: disposition === "open" ? findingKey({ turn: turnOf(round), finding: next }) : null,
		};
	});
}

/**
 * Where open finding `index` (from 0) of `session`'s last round stands among all of its findings, since the
 * tiebreaker's closed ones are out of the open list.
 */
export const rawIndex = ({ last }: Session, index: number): number => openIndexed(last)[index]?.index ?? index;

/** The posted copy open finding `index` of `session`'s last round stands for: its own once posted, else the one it holds. */
export function copyOf(session: Session, index: number): Copy | null {
	const { posted, last } = session;
	const raw = rawIndex(session, index);
	if (posted === undefined) return session.held?.[raw] ?? null;
	return { ...posted, ...findingRef(last, raw + 1) };
}

/** `session` once its last round is stored on `at`, where its findings stand for themselves. */
export function storedOn(session: Session, at: PostedOn): Session {
	const { held: _, ...rest } = session;
	return { ...rest, posted: at };
}

/** Whether `past` is finding `a` settled before: the same title at the same file. */
export const same = (a: Pick<Finding, "file" | "title">) => (past: Past) =>
	past.file === a.file && past.title === a.title;

/** `past` with each of `settled` that was refuted, once. */
export function remembered(past: Past[], settled: Settled[]): Past[] {
	const all = [...past];
	for (const { number: _, disposition, ...finding } of settled)
		if (disposition === "refuted" && !all.some(same(finding))) all.push({ ...finding, disposition });
	return all;
}

/** The refuted outcome of each finding the tiebreaker closed in `rounds`, for the post on PR `at` that holds them. */
export function closedOutcomes(rounds: Round[], at: PostedOn): FindingOutcome[] {
	return rounds.flatMap((round) =>
		(round.closed ?? []).map(({ finding, reason }) => ({
			...at,
			...findingRef(round, finding),
			outcome: "refuted" as const,
			reason: `The tiebreaker dismissed it: ${reason}`,
		})),
	);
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
		for (const { finding } of round.closed ?? []) raiser(round, round.findings[finding - 1]!).refuted++;
	}
	const run = rounds.map(seatKey);
	return [
		...run.flatMap((key) => by.get(key) ?? []),
		...[...by].filter(([key]) => !run.includes(key)).map(([, tally]) => tally),
	];
}

/** A dispute names the raising round and its raw, one-based finding, even after closures renumber responses. */
export function disputedFinding(round: Round, finding: number) {
	const { file, line, title, body } = round.findings[finding - 1]!;
	return {
		roundId: turnOf(round),
		finding,
		path: file,
		start: line,
		end: line,
		title,
		body,
	};
}
