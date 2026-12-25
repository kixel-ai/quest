// The parts of a review post that the server also reads back to `quest`, so both directions share one parser.

import { SEATS, type SeatRole } from "@kixel-ai/quest-protocol/constants";
import { parser } from "@kixel-ai/quest-protocol/parse";

const review = parser("review post");

/** State after the round, before a pending acceptance changes the lock. */
export interface PostedCheckpoint {
	round: number;
	locked: boolean;
	remaining: number;
	afkUnlocked: boolean;
	/** Prior turns explicitly answered, independent of any acceptance pending on this run. */
	answered?: string[];
	scores: Partial<Record<Exclude<SeatRole, "shadow">, number>>;
}

/** Validate both incoming review posts and snapshots read back from the warehouse. */
export function parseCheckpoint(value: unknown, strict = true): PostedCheckpoint {
	const { fail, isObject, exact, flag, whole, score } = review;
	if (!isObject(value) || !isObject(value.scores)) return fail("a checkpoint");
	if (strict) {
		exact(value, ["round", "locked", "remaining", "afkUnlocked", "scores", "answered"], "a checkpoint");
		exact(value.scores, ["pick", "second", "third"], "checkpoint scores");
	}
	const locked = flag(value.locked, "checkpoint lock");
	const remaining = whole(value.remaining, "checkpoint rounds remaining", locked ? 0 : 2);
	const scores: PostedCheckpoint["scores"] = {};
	for (const seat of ["pick", "second", "third"] as const) {
		if (value.scores[seat] !== undefined) scores[seat] = score(value.scores[seat], "checkpoint score");
	}
	// Concurrent hosts may answer more than one panel. The review body bounds the list,
	// and each turn must fit review_rounds.round (UInt16), even when read back from storage.
	let answered: string[] | undefined;
	if (value.answered !== undefined) {
		if (!Array.isArray(value.answered)) return fail("checkpoint answered turns");
		answered = value.answered.map((item) => {
			const turn = review.roundId(item, "checkpoint answered turn");
			if (/[\s\p{Cc}]/u.test(turn)) fail("checkpoint answered turn");
			whole(Number(turn.slice(turn.lastIndexOf(":") + 1)), "checkpoint answered round", 0xffff, 1);
			return turn;
		});
		if (new Set(answered).size !== answered.length) fail("checkpoint answers a turn twice");
	}
	return {
		round: whole(value.round, "checkpoint round", Number.MAX_SAFE_INTEGER - 2, 1),
		locked,
		remaining,
		afkUnlocked: flag(value.afkUnlocked, "checkpoint AFK unlock"),
		scores,
		...(answered && { answered }),
	};
}

/** A choice a reviewer flagged for the maintainer, its lines null where none fits. */
export interface ReviewDecision {
	path: string;
	start: number | null;
	end: number | null;
	title: string;
	body: string;
	/** The seats that flagged it. */
	seats: SeatRole[];
}

/** Parse a flagged choice in an upload or a forge response. */
export function parseReviewDecision(d: unknown, strict = true): ReviewDecision {
	const { isObject, fail, exact, text, oneOf } = review;
	if (!isObject(d)) return fail("a decision");
	if (strict) exact(d, ["path", "start", "end", "title", "body", "seats"], "a decision");
	if (!Array.isArray(d.seats) || !d.seats.length || new Set(d.seats).size !== d.seats.length)
		return fail("a decision's seats");
	return {
		path: text(d.path, "decision path"),
		...review.lines(d.start, d.end, "a decision"),
		title: text(d.title, "decision title"),
		body: text(d.body, "decision body"),
		seats: d.seats.map((seat) => oneOf(seat, SEATS, "decision seat")),
	};
}
