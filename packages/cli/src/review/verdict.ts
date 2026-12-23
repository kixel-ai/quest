// The reply schema a reviewer fills in, and the checks its verdict passes.

import { type Security, securityFinding } from "@kixel-ai/quest-github/review-trust";
import { ReviewFailure, UnreviewedError } from "./errors";
import { JUDGE_SCHEMA } from "./tiebreak";
import {
	type Decision,
	DISPOSITIONS,
	type Finding,
	type Flagged,
	type Round,
	SEVERITIES,
	type Settled,
	type Verdict,
} from "./types";
import { record } from "./values";

const FINDINGS = {
	type: "object",
	additionalProperties: false,
	required: ["reviewed", "score", "rationale", "recommendation", "findings", "decisions"],
	properties: {
		reviewed: { type: "boolean" },
		score: { type: "integer", minimum: 0, maximum: 10 },
		rationale: { type: "string" },
		recommendation: { type: ["string", "null"] },
		findings: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["file", "line", "severity", "title", "body"],
				properties: {
					file: { type: "string" },
					line: { type: ["integer", "null"] },
					severity: { type: "string", enum: SEVERITIES },
					title: { type: "string" },
					body: { type: "string" },
				},
			},
		},
		decisions: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["file", "line", "title", "body"],
				properties: {
					file: { type: "string" },
					line: { type: ["integer", "null"] },
					title: { type: "string" },
					body: { type: "string" },
				},
			},
		},
	},
} as const;

/** A finding's item in a reply that settles the last round's: each names the earlier finding it carries, or null. */
const CARRYING = {
	...FINDINGS.properties.findings.items,
	required: [...FINDINGS.properties.findings.items.required, "carries"],
	properties: {
		...FINDINGS.properties.findings.items.properties,
		carries: { type: ["integer", "null"], minimum: 1 },
	},
} as const;

const EARLIER = {
	type: "array",
	items: {
		type: "object",
		additionalProperties: false,
		required: ["finding", "disposition", "reason", "refutation"],
		properties: {
			finding: { type: "integer", minimum: 1 },
			disposition: { type: "string", enum: DISPOSITIONS },
			refutation: { type: ["string", "null"] },
			reason: { type: "string" },
		},
	},
} as const;

const SECURITY_PASS: readonly Security["pass"][] = ["clear", "failed"];

/**
 * Only include `earlier` when the round has previous findings to settle. Otherwise the reviewer may
 * try to settle the findings it just raised. Only a `contributor`'s PR gets a security pass, so only its reply has
 * `securityPass`, and only a reply `judging` another reviewer's findings has `rulings`.
 */
export const schema = (earlier: number, contributor = false, judging = false) => ({
	...FINDINGS,
	required: [
		...FINDINGS.required,
		...(earlier > 0 ? ["earlier"] : []),
		...(contributor ? ["securityPass"] : []),
		...(judging ? JUDGE_SCHEMA.required : []),
	],
	properties: {
		...FINDINGS.properties,
		...(earlier > 0 && { findings: { type: "array", items: CARRYING }, earlier: EARLIER }),
		...(contributor && { securityPass: { type: "string", enum: SECURITY_PASS } }),
		...(judging && JUDGE_SCHEMA.properties),
	},
});

/**
 * The verdict in a reply, checked against `schema` so a malformed reply fails rather than reads as clean,
 * and settling each of the last round's `earlier` findings, numbered from 1, exactly once. On a `contributor`'s
 * PR its `securityPass` must agree with its findings, so a clean pass cannot block as a placeholder finding.
 */
export function verdict(
	reply: { structured?: unknown; text?: string },
	earlier: number,
	{ responses, contributor = false }: { responses?: string; contributor?: boolean } = {},
): Verdict {
	const fields = record(replied(reply, "the reviewer's reply"));
	// A parsed verdict must confirm review before any of its other fields can be repaired.
	if (fields?.reviewed === undefined) throw new UnreviewedError("missing reviewed", fields?.rationale);
	if (fields.reviewed === false) throw new UnreviewedError("reviewed=false", fields.rationale);
	if (fields.reviewed !== true) throw new UnreviewedError("invalid reviewed", fields.rationale);
	const list = fields.findings;
	if (!Array.isArray(list)) throw new Error("the reviewer's reply has no findings list");
	const score = fields.score;
	if (score === 0 && list.length === 0) throw new UnreviewedError("score=0 with no findings", fields.rationale);
	if (!(Number.isSafeInteger(score) && (score as number) >= 0 && (score as number) <= 10)) {
		throw new Error("the reviewer's reply has no score from 0 to 10");
	}
	if (typeof fields.rationale !== "string" || fields.rationale.trim() === "") {
		throw new Error("the reviewer's reply has no rationale for its score");
	}
	const recommendation = fields.recommendation;
	if (!(recommendation === null || (typeof recommendation === "string" && recommendation.trim() !== ""))) {
		throw new Error("the reviewer's reply has no recommendation, null or text");
	}
	const found = list.map((item, index) => {
		const finding = record(item);
		const line = finding?.line;
		if (
			finding === undefined ||
			typeof finding.file !== "string" ||
			!(line === null || (Number.isSafeInteger(line) && (line as number) > 0)) ||
			!SEVERITIES.includes(finding.severity as Finding["severity"]) ||
			typeof finding.title !== "string" ||
			typeof finding.body !== "string" ||
			finding.file.trim() === "" ||
			finding.title.trim() === "" ||
			finding.body.trim() === ""
		) {
			throw new Error(`the reviewer's finding ${index + 1} does not match the schema`);
		}
		const carries = finding.carries;
		if (
			earlier === 0
				? carries !== undefined && carries !== null
				: !(carries === null || (Number.isSafeInteger(carries) && (carries as number) >= 1))
		)
			throw new Error(`the reviewer's finding ${index + 1} carries no earlier finding of the schema's`);
		return {
			file: finding.file,
			line: line as number | null,
			severity: finding.severity as Finding["severity"],
			title: finding.title,
			body: finding.body,
			// A note holds nothing, so it carries nothing either; the earlier finding it repeats was refuted.
			...(typeof carries === "number" && finding.severity !== "low" && { carries }),
		};
	});
	if ((score as number) >= 9 && found.some((f) => f.severity !== "low"))
		throw new Error("a score of 9 or 10 cannot have a finding above low");
	const answers = earlier === 0 && fields.earlier === undefined ? [] : fields.earlier;
	if (!Array.isArray(answers)) throw new Error("the reviewer's reply has no earlier list");
	const settled = answers.map((item, index) => {
		const answer = record(item);
		if (
			answer === undefined ||
			!Number.isSafeInteger(answer.finding) ||
			!DISPOSITIONS.includes(answer.disposition as Settled["disposition"]) ||
			typeof answer.reason !== "string" ||
			answer.reason.trim() === ""
		) {
			throw new Error(`the reviewer's earlier entry ${index + 1} does not match the schema`);
		}
		const refutation = answer.refutation;
		if (
			refutation !== null &&
			(typeof refutation !== "string" || !refutation.trim() || !responses?.includes(refutation))
		)
			throw new Error(`earlier entry ${index + 1} needs a verbatim writer refutation from the responses or null`);
		return {
			refutation,
			finding: answer.finding as number,
			disposition: answer.disposition as Settled["disposition"],
			reason: answer.reason,
		};
	});
	const numbers = settled.map((answer) => answer.finding).sort((a, b) => a - b);
	if (numbers.length !== earlier || numbers.some((n, i) => n !== i + 1)) {
		throw new Error(`the reviewer's reply does not settle each of the last round's ${earlier} finding(s) once`);
	}
	// A finding still open is one this round reports again, above low, naming it once; one left out of `findings`
	// would read as clean, and a note holds nothing, so it cannot stand for one either.
	const open = settled
		.filter((answer) => answer.disposition === "open")
		.map((answer) => answer.finding)
		.sort((a, b) => a - b);
	const carried = found
		.filter((finding) => finding.carries !== undefined)
		.map((finding) => finding.carries!)
		.sort((a, b) => a - b);
	if (carried.length !== open.length || carried.some((n, i) => n !== open[i])) {
		throw new Error(
			`the reviewer's reply keeps earlier finding(s) ${open.join(", ") || "none"} open but its findings above low carry ${carried.join(", ") || "none"}`,
		);
	}
	// A reply from a CLI that does not enforce the schema may leave out an empty list.
	const flagged = fields.decisions ?? [];
	if (!Array.isArray(flagged)) throw new Error("the reviewer's reply has no decisions list");
	const decisions = flagged.map((item, index) => {
		const decision = record(item);
		const line = decision?.line;
		if (
			decision === undefined ||
			typeof decision.file !== "string" ||
			!(line === null || (Number.isSafeInteger(line) && (line as number) > 0)) ||
			typeof decision.title !== "string" ||
			typeof decision.body !== "string" ||
			decision.file.trim() === "" ||
			decision.title.trim() === "" ||
			decision.body.trim() === ""
		)
			throw new Error(`the reviewer's decision ${index + 1} does not match the schema`);
		return { file: decision.file, line: line as number | null, title: decision.title, body: decision.body };
	});
	const securityPass = fields.securityPass as Security["pass"];
	if (contributor) {
		if (!SECURITY_PASS.includes(securityPass))
			throw new Error("the reviewer's reply has no securityPass, clear or failed");
		const failures = found.filter((finding) => securityFinding(finding.title));
		if (securityPass === "clear" && failures.length > 0)
			throw new Error(
				"`securityPass` is clear but a finding is titled `Security pass:`: set it to failed if that finding is a " +
					"threat, else drop the finding if it reports no problem or retitle it without the prefix",
			);
		if (securityPass === "failed" && failures.length === 0)
			throw new Error("`securityPass` is failed but no finding is titled `Security pass:`");
		// A note holds nothing, so the head would be blocked with nothing to fix.
		if (failures.some((finding) => finding.severity === "low"))
			throw new Error("a `Security pass:` finding cannot be low");
	}
	return {
		score: score as number,
		rationale: fields.rationale,
		recommendation,
		findings: found,
		earlier: settled,
		decisions,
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

/** Keep the first report of each choice and every seat that flagged it. */
export function mergeDecisions(known: readonly Flagged[], added: readonly Flagged[]): Flagged[] {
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
export function replied(reply: { structured?: unknown; text?: string }, what: string): unknown {
	if (reply.structured !== undefined) return reply.structured;
	try {
		return JSON.parse(reply.text ?? "");
	} catch {
		throw new ReviewFailure("reply is not JSON", `${what} is not JSON`);
	}
}
