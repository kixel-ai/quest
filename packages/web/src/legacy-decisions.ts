import { type DecisionCategory, type DecisionRecord, parseDecisions, type Seat } from "@kixel-ai/quest-core/core";

// The decision posts this Worker still stores and replays: `quest` once sent `outcome`, `disputes`, and the
// `review-dispute` category, which the strict shape in `quest/core` dropped. Delete this file with the Worker.

const OUTCOMES = ["reworked", "reverted"] as const;
const RULERS = ["level", "maintainer"] as const;
const SIDES = ["writer", "reviewer"] as const;

/** The ruling that closed a refuted finding's dispute. */
export interface Dispute {
	roundId: string;
	finding: number;
	reviewer: Seat;
	writer: Seat;
	ruledBy: (typeof RULERS)[number];
	sidedWith: (typeof SIDES)[number];
}

/** A decision as an older `quest` sent it. */
export interface LegacyDecision extends Omit<DecisionRecord, "category"> {
	category: DecisionCategory | "review-dispute";
	outcome?: (typeof OUTCOMES)[number] | null;
	disputes?: Dispute[];
}

type Fields = Record<string, unknown>;

const fail = (field: string): never => {
	throw new Error(`malformed decision post: ${field}`);
};
const object = (value: unknown, field: string): Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : fail(field);
const text = (value: unknown, field: string) => (typeof value === "string" && value !== "" ? value : fail(field));
const oneOf = <T extends string>(value: unknown, options: readonly T[], field: string): T =>
	options.includes(value as T) ? (value as T) : fail(field);

function seat(value: unknown, what: string): Seat {
	const fields = object(value, what);
	if (Object.keys(fields).some((key) => !["harness", "model", "effort"].includes(key)))
		fail(`${what} has an unknown field`);
	return {
		harness: text(fields.harness, `${what}'s harness`),
		model: text(fields.model, `${what}'s model`),
		effort: text(fields.effort, `${what}'s effort`),
	};
}

function dispute(value: unknown): Dispute {
	const fields = object(value, "a dispute");
	const keys = ["roundId", "finding", "reviewer", "writer", "ruledBy", "sidedWith"];
	if (Object.keys(fields).some((key) => !keys.includes(key))) fail("a dispute has an unknown field");
	const roundId = text(fields.roundId, "a dispute's round");
	if (!/^[^:\s]+:.+:[1-9]\d*$/.test(roundId)) fail("a dispute's round is not harness:session:round");
	if (!Number.isSafeInteger(fields.finding) || (fields.finding as number) < 1) fail("a dispute's finding");
	return {
		roundId,
		finding: fields.finding as number,
		reviewer: seat(fields.reviewer, "a dispute's reviewer"),
		writer: seat(fields.writer, "a dispute's writer"),
		ruledBy: oneOf(fields.ruledBy, RULERS, "a dispute's ruling"),
		sidedWith: oneOf(fields.sidedWith, SIDES, "a dispute's side"),
	};
}

/**
 * A decision post's body, taking decisions with or without `outcome` and `disputes` and in the `review-dispute`
 * category. Everything else parses as `parseDecisions` does, failing whole on any malformed decision or one sent twice.
 */
export function parseLegacyDecisions(value: unknown): LegacyDecision[] {
	const post = object(value, "the post is not an object");
	if (!Array.isArray(post.decisions)) return fail("the post has no decision list");
	const legacy = post.decisions.map((d) => {
		const fields = object(d, "a decision");
		const { outcome, disputes, ...rest } = fields;
		// The strict parser has no `review-dispute`, so it reads the rest of the decision under another category.
		const ruled = rest.category === "review-dispute";
		const strict = ruled ? { ...rest, category: "local-choice" } : rest;
		const extra: Pick<LegacyDecision, "outcome" | "disputes"> = {};
		if (outcome !== undefined)
			extra.outcome = outcome === null ? null : oneOf(outcome, OUTCOMES, "a decision's outcome");
		if (disputes !== undefined) {
			if (!Array.isArray(disputes)) fail("a decision's disputes");
			extra.disputes = (disputes as unknown[]).map(dispute);
		}
		if (ruled !== (extra.disputes ?? []).length > 0)
			fail("a decision holds disputes exactly when its category is review-dispute");
		return { strict, ruled, extra };
	});
	const parsed = parseDecisions({ ...post, decisions: legacy.map((d) => d.strict) }).decisions;
	return parsed.map((d, i) => {
		const { ruled, extra } = legacy[i] as (typeof legacy)[number];
		return { ...d, category: ruled ? "review-dispute" : d.category, ...extra };
	});
}
