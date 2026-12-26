// The open findings another host's review left on a PR, as Kixel Quest recorded them, for this host's round to settle.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { securityFinding } from "@kixel-ai/quest-github/review-trust";
import type { PullProgress, ReviewAttempt, ReviewedFinding, ReviewedSeat } from "@kixel-ai/quest-protocol/pr-state";
import { ReviewInputError } from "./errors";
import { REVIEW_HARNESSES } from "./harness";
import type { Copy } from "./outcomes";
import type { Open } from "./seats";
import { samePull } from "./state";
import { located, type PostedOn, type SeatId, sameSeat, seatKey, type Tally } from "./types";
import { digest } from "./values";

/** A recorded turn's `harness:session:round` ID in parts; only the session can hold a colon. */
function turnParts(id: string) {
	const first = id.indexOf(":");
	const last = id.lastIndexOf(":");
	const reviewer = REVIEW_HARNESSES.find((each) => each === id.slice(0, first));
	return { reviewer, session: id.slice(first + 1, last), round: Number(id.slice(last + 1)) };
}

function seatOf({ id, seat }: ReviewedSeat): SeatId {
	const { reviewer } = turnParts(id);
	if (reviewer === undefined)
		throw new ReviewInputError(
			`another host's review left findings open from ${id}, a reviewer this quest cannot run; pass --new to review the whole change again`,
		);
	return { reviewer, ...(seat !== "pick" && { seat }) };
}

/** The seat that first raised `found`, following the carries of `attempts`, oldest first, back from it. */
function raiser(found: ReviewedFinding, holder: SeatId, attempts: readonly ReviewAttempt[]): SeatId {
	let at = `${found.turn}#${found.finding}`;
	let raised = holder;
	for (const { seats } of [...attempts].reverse())
		for (const seat of seats) {
			const carried = seat.findings.find(({ carriedTo }) => carriedTo === at);
			if (carried === undefined) continue;
			at = `${carried.turn}#${carried.finding}`;
			raised = seatOf(seat);
			break;
		}
	return raised;
}

/** A posted copy's turn, as Kixel Quest names it. */
export const turnOf = ({ harness, session, round }: Pick<Copy, "harness" | "session" | "round">) =>
	`${harness}:${session}:${round}`;

/** The turns of every run recorded on a PR. */
export const recordedTurns = (progress: PullProgress | null) =>
	(progress?.attempts ?? []).flatMap(({ seats }) => seats.map(({ id }) => id));

/** How another host's runs change what this clone's next round settles. */
export interface Merged {
	/** What is open now, numbered from 1: this clone's findings, then the other host's. */
	opens: Open[];
	/** The clone's findings another host settled or carried, and those another host left open. */
	settled: Open[];
	added: Open[];
}

/**
 * `local`, this clone's open findings, merged with what other hosts recorded on `pull`. A local one stays open unless its
 * posted copy has an outcome. Those of the latest run, and of any recorded without an order, are
 * added unless their turn is among `known`, those this clone ran or already
 * settled, whose upload may still be queued. On a contributor's PR no recorded outcome closes a `Security pass:` finding,
 * since any poster can write one.
 */
export function merged(
	progress: PullProgress | null,
	pull: PostedOn,
	local: readonly Open[],
	known: ReadonlySet<string>,
	contributor: boolean,
): Merged {
	const attempts = progress?.attempts ?? [];
	const outcomes = new Map(
		attempts.flatMap(({ seats }) =>
			seats.flatMap(({ findings }) =>
				findings.map(({ turn, finding, outcome }) => [`${turn}#${finding}`, outcome] as const),
			),
		),
	);
	const closed = (title: string, outcome: ReviewedFinding["outcome"] | undefined) =>
		outcome != null && !(contributor && securityFinding(title));
	const settled = local.filter(
		({ finding, copy }) =>
			copy !== null && samePull(copy, pull) && closed(finding.title, outcomes.get(`${turnOf(copy)}#${copy.finding}`)),
	);
	// Nothing says what an unordered run, such as one of a head not pushed yet, came before, so all of its open ones stand.
	const latest = attempts.filter(({ ordered = true }) => ordered).at(-1);
	const left = attempts
		.filter((each) => each === latest || each.ordered === false)
		.flatMap(({ seats }) => seats)
		.filter(({ id, open }) => open && !known.has(id));
	// Two runs can record one turn, as when a status is set only on a retry.
	const added = [...new Map(left.map((seat) => [seat.id, seat])).values()].flatMap((seat) => {
		const unsettled = seat.findings.filter(({ open, title, outcome }) => open && !closed(title, outcome));
		if (unsettled.length === 0) return [];
		const holder = seatOf(seat);
		const { session, round } = turnParts(seat.id);
		return unsettled.map((found): Open => {
			const { finding, severity, file, line, title, body } = found;
			// Only the run is recorded, so nothing says what to settle, and skipping it could pass the head over it.
			if (title === "")
				throw new ReviewInputError(
					`another host's review left finding ${finding} of ${seat.id} open, but Kixel Quest holds no text for it; pass --new to review the whole change again`,
				);
			const raised = raiser(found, holder, attempts);
			return {
				number: 0,
				finding: { file, line, severity, title, body, ...(!sameSeat(raised, holder) && { raised }) },
				holder,
				copy: { ...pull, harness: holder.reviewer, session, round, finding },
			};
		});
	});
	const opens = [...local.filter((each) => !settled.includes(each)), ...added];
	return { opens: opens.map((each, i) => ({ ...each, number: i + 1 })), settled, added };
}

/**
 * Refuse a round whose open findings other hosts changed until its writer answers them as numbered now: `file` keeps which
 * list this clone last printed, so responses to an older report never settle another host's findings.
 */
export function requireAnswers(opens: readonly Open[], responses: string | undefined, file: string): void {
	const shown = digest(JSON.stringify(opens.map(({ finding, copy }) => [copy, finding.file, finding.title])));
	if (responses !== undefined && existsSync(file) && readFileSync(file, "utf8") === shown) return;
	writeFileSync(file, shown);
	const list = opens.map(({ number, finding }) =>
		[
			`${number}. ${finding.severity} ${located(finding)} ${finding.title}`,
			...finding.body.split("\n").map((line) => `  ${line}`),
		].join("\n"),
	);
	throw new ReviewInputError(
		[
			`another host's review changed this PR's open findings; pass --responses with a fix or refutation for each of these ${opens.length} by its number here, or --new to drop them:`,
			...list,
		].join("\n\n"),
	);
}

/** `tallies` less each finding `settled` elsewhere, with each of `added` counted for the seat that raised it. */
export function recounted(tallies: readonly Tally[], { settled, added }: Merged): Tally[] {
	const by = new Map(tallies.map((tally) => [seatKey(tally), { ...tally, findings: { ...tally.findings } }]));
	const count = ({ finding, holder }: Open, by1: number) => {
		const seat = finding.raised ?? holder;
		const tally = by.get(seatKey(seat)) ?? {
			...seat,
			rounds: 0,
			findings: { high: 0, medium: 0, low: 0 },
			fixed: 0,
			refuted: 0,
		};
		tally.findings[finding.severity] += by1;
		by.set(seatKey(seat), tally);
	};
	for (const each of settled) count(each, -1);
	for (const each of added) count(each, 1);
	return [...by.values()];
}
