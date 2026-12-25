// The parts of a review post that the server also reads back to `quest`, so both directions share one schema.

import { SEATS } from "@kixel-ai/quest-protocol/constants";
import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

/** A round's place in its session, which `review_rounds.round` holds as a UInt16. */
const ROUND = 0xffff;

const answeredTurn = s.refine(s.roundId, (turn, at) => {
	if (/[\s\p{Cc}]/u.test(turn)) at.fail("holds a space or control character");
	if (Number(turn.slice(turn.lastIndexOf(":") + 1)) > ROUND) at.fail(`names a round past ${ROUND}`);
});

const checkpointFields = s.object({
	round: s.integer({ min: 1, max: Number.MAX_SAFE_INTEGER - 2 }),
	locked: s.boolean,
	remaining: s.integer({ min: 0, max: 2 }),
	afkUnlocked: s.boolean,
	scores: s.object({
		pick: s.optional(s.score),
		second: s.optional(s.score),
		third: s.optional(s.score),
	}),
	/**
	 * Prior turns explicitly answered, independent of any acceptance pending on this run. Concurrent hosts may answer
	 * more than one panel, and the review body bounds the list.
	 */
	answered: s.optional(s.array(answeredTurn, { unique: (turn) => turn })),
});

/** State after the round, before a pending acceptance changes the lock. */
export type PostedCheckpoint = Infer<typeof checkpointFields>;

/** The schema of incoming review posts' checkpoints and snapshots read back from the warehouse. */
export const checkpoint = s.refine(checkpointFields, ({ locked, remaining }, at) => {
	if (locked && remaining > 0) at.fail("is not 0 though the review is locked", "remaining");
});

/** Validate a snapshot read back from the warehouse. */
export const parseCheckpoint = (value: unknown): PostedCheckpoint => parse(checkpoint, value, "review checkpoint");

const decisionFields = s.object({
	path: s.text,
	...s.lines,
	title: s.text,
	body: s.text,
	/** The seats that flagged it. */
	seats: s.array(s.enum(SEATS), { min: 1, unique: (seat) => seat }),
});

/** A choice a reviewer flagged for the maintainer, its lines null where none fits. */
export type ReviewDecision = Infer<typeof decisionFields>;

/** The schema of a flagged choice in an upload or a server response. */
export const reviewDecision = s.refine(decisionFields, s.range);

/** Validate a flagged choice. */
export const parseReviewDecision = (value: unknown): ReviewDecision => parse(reviewDecision, value, "review decision");
