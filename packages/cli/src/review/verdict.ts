// The reply schema a reviewer fills in, and the checks its verdict passes.

import { ASK_FIRST_GATES, type AskFirst } from "@kixel-ai/quest-core/reviews";
import { type Security, securityFinding } from "@kixel-ai/quest-github/review-trust";
import { type Infer, parse, type Schema, s, toJsonSchema } from "@kixel-ai/quest-protocol/schema";
import { ReviewFailure, UnreviewedError } from "./errors";
import { type Decision, DISPOSITIONS, type Flagged, type Round, SEVERITIES, type Verdict } from "./types";
import { record } from "./values";

/** Text that says something. The reviewer's JSON Schema leaves the rule out, so the parser repairs it. */
const prose = s.refine(s.string(), (value, at) => {
	if (value.trim() === "") at.fail("is blank");
});
const line = s.nullable(
	s.refine(s.integer(), (value, at) => {
		if (value < 1) at.fail("is not a line number");
	}),
);

const decision = s.object({ file: prose, line, title: prose, body: prose });
const finding = s.object({ file: prose, line, severity: s.enum(SEVERITIES), title: prose, body: prose });
const settled = s.object({ finding: s.ordinal, disposition: s.enum(DISPOSITIONS), reason: prose });

const gates = s.array(s.enum(ASK_FIRST_GATES));

const reply = s.object({
	reviewed: s.literal(true),
	score: s.score,
	rationale: prose,
	recommendation: s.nullable(prose),
	findings: s.array(finding),
	// A CLI that does not enforce the schema may leave out an empty list, or send null.
	decisions: s.default(
		s.preprocess((value) => value ?? [], s.array(decision)),
		[],
	),
	// A reply that leaves it out attests nothing about the gates, which holds the head from landing unasked.
	askFirst: s.optional(gates),
});

/** What the reviewer fills in: `reviewed` is its to answer, though the parser reads only a true one, and `askFirst` required. */
const asked = { ...reply.shape, reviewed: s.boolean, askFirst: gates };

/**
 * A reply's fields. It holds `earlier`, and each finding `carries`, only when the round has previous findings to
 * settle, since otherwise the reviewer may try to settle the findings it just raised; one volunteered empty is ignored.
 * Only a `contributor`'s PR gets a security pass, so only its reply has `securityPass`.
 */
const settling = {
	/** The earlier finding this one reports again, or null. */
	findings: s.array(s.object({ ...finding.shape, carries: s.nullable(s.ordinal) })),
	earlier: s.array(settled),
};
const settlingNone = {
	findings: s.array(s.object({ ...finding.shape, carries: s.ignored(s.literal(null)) })),
	earlier: s.ignored(s.array(settled, { max: 0 })),
};
const pass = { securityPass: s.enum(["clear", "failed"]) };

/** The JSON Schema of the reply to a round with `earlier` findings to settle. */
export const schema = (earlier: number, contributor = false) =>
	toJsonSchema(s.object({ ...asked, ...(earlier > 0 ? settling : settlingNone), ...(contributor && pass) }));

type Reply = Omit<Infer<typeof reply>, "findings"> & {
	findings: (Infer<typeof finding> & { carries?: number | null })[];
	earlier?: Infer<typeof settled>[];
	securityPass?: Security["pass"];
};

/**
 * The verdict in a reply, checked against `schema` so a malformed reply fails rather than reads as clean,
 * and settling each of the last round's `earlier` findings, numbered from 1, exactly once. On a `contributor`'s
 * PR its `securityPass` must agree with its findings, so a clean pass cannot block as a placeholder finding.
 */
export function verdict(
	answer: { structured?: unknown; text?: string },
	earlier: number,
	contributor = false,
): Verdict {
	const value = replied(answer, "the reviewer's reply");
	const fields = record(value);
	// A parsed verdict must confirm review before any of its other fields can be repaired.
	if (fields?.reviewed === undefined) throw new UnreviewedError("missing reviewed", fields?.rationale);
	if (fields.reviewed === false) throw new UnreviewedError("reviewed=false", fields.rationale);
	if (fields.reviewed !== true) throw new UnreviewedError("invalid reviewed", fields.rationale);
	// A note holds nothing, so a zero with only notes would pass the head.
	if (
		fields.score === 0 &&
		Array.isArray(fields.findings) &&
		fields.findings.every((each) => record(each)?.severity === "low")
	)
		throw new UnreviewedError("score=0 with no findings above low", fields.rationale);
	const shape: Schema<Reply> = s.object({
		...reply.shape,
		...(earlier > 0 ? settling : settlingNone),
		...(contributor && pass),
	});
	// A CLI that does not enforce the schema may also add a field.
	const read = parse(shape, value, "reviewer reply", { strict: false });
	const { score, rationale, recommendation, decisions, askFirst, securityPass } = read;
	const found = read.findings.map(({ carries, ...each }) => ({
		...each,
		// A note holds nothing, so it carries nothing either; the earlier finding it repeats was refuted.
		...(typeof carries === "number" && each.severity !== "low" && { carries }),
	}));
	if (score >= 9 && found.some((f) => f.severity !== "low"))
		throw new Error("a score of 9 or 10 cannot have a finding above low");
	const answers = read.earlier ?? [];
	const numbers = answers.map((each) => each.finding).sort((a, b) => a - b);
	if (numbers.length !== earlier || numbers.some((n, i) => n !== i + 1)) {
		throw new Error(`the reviewer's reply does not settle each of the last round's ${earlier} finding(s) once`);
	}
	// A finding still open is one this round reports again, above low, naming it once; one left out of `findings`
	// would read as clean, and a note holds nothing, so it cannot stand for one either.
	const open = answers
		.filter((each) => each.disposition === "open")
		.map((each) => each.finding)
		.sort((a, b) => a - b);
	const carried = found.flatMap((each) => each.carries ?? []).sort((a, b) => a - b);
	if (carried.length !== open.length || carried.some((n, i) => n !== open[i])) {
		throw new Error(
			`the reviewer's reply keeps earlier finding(s) ${open.join(", ") || "none"} open but its findings above low carry ${carried.join(", ") || "none"}`,
		);
	}
	if (contributor) {
		const failures = found.filter((each) => securityFinding(each.title));
		if (securityPass === "clear" && failures.length > 0)
			throw new Error(
				"`securityPass` is clear but a finding is titled `Security pass:`: set it to failed if that finding is a " +
					"threat, else drop the finding if it reports no problem or retitle it without the prefix",
			);
		if (securityPass === "failed" && failures.length === 0)
			throw new Error("`securityPass` is failed but no finding is titled `Security pass:`");
		// A note holds nothing, so the head would be blocked with nothing to fix.
		if (failures.some((each) => each.severity === "low")) throw new Error("a `Security pass:` finding cannot be low");
	}
	return {
		score,
		rationale,
		recommendation,
		findings: found,
		earlier: answers,
		decisions,
		...(askFirst && { askFirst }),
		...(contributor && { securityPass }),
	};
}

/** `known` with each of `rounds`' decisions it lacks added, and the seat of each round that flagged one added to it. */
export function flaggedUnion(known: readonly Flagged[], rounds: readonly Round[]): Flagged[] {
	return mergeDecisions(
		known,
		rounds.flatMap((round) =>
			round.unchanged
				? []
				: (round.decisions ?? []).map((decision) => ({
						...decision,
						seats: [round.seat ?? "pick"],
					})),
		),
	);
}

/** `known` with each `Ask first` gate `rounds` found tripped, in the order a status names them. */
export function trippedGates(known: readonly AskFirst[], rounds: readonly Round[]): AskFirst[] {
	const tripped = new Set([...known, ...rounds.flatMap((round) => round.askFirst ?? [])]);
	return ASK_FIRST_GATES.filter((gate) => tripped.has(gate));
}

/** Keep the first report of each choice and every seat that flagged it. */
function mergeDecisions(known: readonly Flagged[], added: readonly Flagged[]): Flagged[] {
	const union = known.map((each) => ({ ...each, seats: [...each.seats] }));
	for (const decision of added) {
		const found = union.find((each) => sameDecision(each, decision));
		if (!found) union.push({ ...decision, seats: [...decision.seats] });
		else for (const seat of decision.seats) if (!found.seats.includes(seat)) found.seats.push(seat);
	}
	return union;
}

// Not by line, which moves between heads.
const sameDecision = (a: Decision, b: Decision) =>
	a.file === b.file && a.title.trim().toLowerCase() === b.title.trim().toLowerCase();

/** A schema reply's value: what the CLI parsed, else its text as JSON. */
function replied(reply: { structured?: unknown; text?: string }, what: string): unknown {
	if (reply.structured !== undefined) return reply.structured;
	try {
		return JSON.parse(reply.text ?? "");
	} catch {
		throw new ReviewFailure("reply is not JSON", `${what} is not JSON`);
	}
}
