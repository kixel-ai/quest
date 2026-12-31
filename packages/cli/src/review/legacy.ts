// The one-time reader for review state saved before the RoundRecord log.

import { ASK_FIRST_GATES, findingOutcomes, outcomeKey, postedCopy } from "@kixel-ai/quest-core/reviews";
import { type At, type Infer, parse, SchemaError, type Shape, s } from "@kixel-ai/quest-protocol/schema";
import { ReviewInputError } from "./errors";
import { REVIEW_HARNESSES } from "./harness";
import type { RoundRecord } from "./reducer";
import { finding, flagged, round, sameSeat, tally, unneeded } from "./types";
import { digest } from "./values";

const saved = <P extends Shape>(shape: P) => s.object(shape, { passthrough: true });
const seat = s.optional(s.enum(["second", "third"] as const));
const postedOn = saved({ repository: s.string(), number: s.integer() });
const summary = saved({
	head: s.optional(s.string()),
	mergeBase: s.optional(s.string()),
	level: s.optional(s.size),
	score: s.optional(s.score),
	at: s.optional(s.number()),
	alone: s.optional(s.boolean),
	findings: s.array(s.unknown),
});
const legacySession = saved({
	reviewer: s.enum(REVIEW_HARNESSES),
	seat,
	session: s.string(),
	started: s.number(),
	rounds: s.array(summary, { min: 1 }),
	last: round,
	unneeded: s.optional(unneeded),
	posted: s.optional(postedOn),
	held: s.optional(
		s.array(s.nullable(postedCopy), { unique: (copy) => (copy === null ? Symbol() : outcomeKey(copy)) }),
	),
	given: saved({ instructions: s.string(), rules: s.nullable(s.string()), body: s.nullable(s.string()) }),
});

const legacyShape = {
	continuedFrom: s.optional(s.string()),
	sessions: s.array(legacySession),
	tallies: s.array(tally),
	history: s.optional(
		s.array(saved({ ...finding.shape, disposition: s.enum(["refuted", "accepted"] as const), reason: s.string() })),
	),
	floor: saved({ level: s.size, head: s.string(), pull: s.optional(postedOn) }),
	turns: s.optional(s.array(s.string())),
	pending: s.optional(findingOutcomes),
	runSeat: seat,
	acceptedAt: s.optional(s.number()),
	failedAt: s.optional(s.array(s.number())),
	askFirst: s.optional(s.array(s.enum(ASK_FIRST_GATES))),
	decisions: s.optional(s.array(saved({ ...flagged.shape }))),
};
const validateLegacy = (
	{ sessions, tallies }: { sessions: LegacySession[]; tallies: Infer<typeof tally>[] },
	at: At,
) => {
	for (const [index, session] of sessions.entries()) {
		if (!tallies.some((each) => sameSeat(each, session))) at.fail("has no tally", "sessions", index);
		if (session.seat && sessions.findIndex((each) => each.seat === session.seat) !== index)
			at.fail("repeats another session's seat", "sessions", index, "seat");
	}
};
const legacyState = s.refine(saved(legacyShape), validateLegacy);

export const legacyRecord = s.refine(
	saved({ kind: s.literal("legacy"), legacyDigest: s.optional(s.string()), ...legacyShape }),
	validateLegacy,
);
export type LegacyRecord = Infer<typeof legacyRecord>;
export type LegacySession = Infer<typeof legacySession>;

/** Parse the mutable object written before #2996 and make it the reducer's index-zero seed. */
export function importLegacy(value: unknown): RoundRecord {
	try {
		const state = parse(legacyState, value, "saved review by an older quest", { strict: false });
		return { kind: "legacy", legacyDigest: digest(JSON.stringify(value)), ...state } as LegacyRecord as RoundRecord;
	} catch (error) {
		if (error instanceof SchemaError)
			throw new ReviewInputError(`saved by an older quest is malformed: ${error.message}; pass --new`);
		throw error;
	}
}

/** Convert a pre-log session to the track used by the reducer. */
export function currentSession(session: LegacySession) {
	const latest = session.rounds[session.rounds.length - 1];
	const relieved = latest?.findings.length === 0 && session.last.findings.length > 0;
	return {
		reviewer: session.reviewer,
		...(session.seat !== undefined && { seat: session.seat }),
		last: session.last,
		given: session.given,
		mergeBase: latest?.mergeBase ?? session.last.base.sha,
		level: latest?.level ?? session.last.size,
		alone: latest?.alone === true,
		at: latest?.at ?? session.started,
		notes: session.last.notes,
		...(session.unneeded !== undefined && { unneeded: session.unneeded }),
		...(session.posted !== undefined && { posted: session.posted }),
		...(relieved ? { relieved: true as const } : session.held !== undefined && { held: session.held }),
	};
}
