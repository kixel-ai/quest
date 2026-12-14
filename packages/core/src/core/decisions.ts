import type { Seat } from "./breakage";
import { parser } from "@kixel-ai/quest-protocol/parse";
import { ROLES, type Role } from "./record";
import { sectionItems } from "./review";

// A decision an agent made or surfaced, and how it landed, as `quest` sends it to Kixel Quest's raw log beside the
// session records: the evidence behind removing a gate, so each carries who proposed it, whether a person saw it, and
// what the person did. Kixel Quest imports this shape and parser, so sender and store agree.

/** What a decision was about, by the cheapest gate that could review it. */
export const DECISION_CATEGORIES = [
	"plan",
	"architecture",
	"public-api",
	"scope",
	"review-dispute",
	"review-accept",
	"follow-up",
	"merge-pick",
	"local-choice",
] as const;
export type DecisionCategory = (typeof DECISION_CATEGORIES)[number];

/** How the maintainer answered a surfaced decision: agreed with the recommendation, picked another option, or typed their own. */
export const DECISION_ANSWERS = ["agreed", "other-option", "override"] as const;
export type DecisionAnswer = (typeof DECISION_ANSWERS)[number];

/** What became of a decision's work afterwards. Nothing produces it; a store still reads it from older posts. */
export const DECISION_OUTCOMES = ["reworked", "reverted"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

/** The ruling that closed a dispute: a higher level's seat or the maintainer. Nothing posts one; see `DecisionRecord.disputes`. */
export const DISPUTE_RULERS = ["level", "maintainer"] as const;
export type DisputeRuler = (typeof DISPUTE_RULERS)[number];

/** Who proposed a decision, and under which experiment arm and cohort it ran, null where none applied. */
export interface DecisionActor extends Seat {
	role: Role;
	arm: string | null;
	cohort: string | null;
}

/** The maintainer's load when it was decided, so an agreement rate never hides rubber-stamping or prompt volume. */
export interface MaintainerLoad {
	/** The prompts the deciding session has put to the maintainer on the PR so far, this one included. */
	prompts: number;
	/** The `## Waiting` items open on the PR. */
	waiting: number;
	/** Milliseconds from asking to the answer; null for a decision nobody was asked. */
	answerMs: number | null;
}

/** Whom a refuted finding's ruling sided with, attributed to the reviewer's seat and the writer's. */
export interface DisputeOutcome {
	/** The disputed finding's round as `harness:session:round`. */
	roundId: string;
	/** The finding's place in that round, from 1. */
	finding: number;
	reviewer: Seat;
	writer: Seat;
	ruledBy: DisputeRuler;
	sidedWith: "writer" | "reviewer";
}

/**
 * One decision. A resend under the same repository, actor harness, session, surfacing, and index replaces it, so a
 * session's asked and unasked decisions each number from 1 without replacing the other's.
 */
export interface DecisionRecord {
	repository: string;
	/** The PR it concerns, null for one made before a PR existed. */
	number: number | null;
	/** The deciding session, its harness's own ID, and the decision's place in it, from 1. */
	session: string;
	index: number;
	/** When it was decided, ISO 8601 UTC. */
	at: string;
	/** One line saying what was decided, so an audit can match it to the PR's `## Decisions`. */
	title: string;
	actor: DecisionActor;
	category: DecisionCategory;
	/** Whether it was put to the maintainer for approval, rather than made unasked. */
	surfaced: boolean;
	/** The options the agent recommended and the person picked, as a prompt labels them; null where unasked. */
	recommended: string | null;
	picked: string | null;
	/** Null for a decision nobody was asked or has not answered yet. */
	answer: DecisionAnswer | null;
	/**
	 * The prompt that asked it, shared by every question batched into that prompt so their one wait counts once; null or
	 * absent where its sender names none.
	 */
	dialogId?: string | null;
	/** Legacy input only: older posts carry null; the CLI no longer sends it. */
	outcome?: DecisionOutcome | null;
	load: MaintainerLoad;
	/** Legacy input only: older posts carry an empty list; the CLI no longer sends it, and ingest refuses rulings. */
	disputes?: DisputeOutcome[];
	/** The rules the actor ran under, as its sender names them. */
	rulesVersion: string;
}

/** What `quest` posts at once: its decisions. */
export interface DecisionUpload {
	decisions: DecisionRecord[];
}

const { fail, isObject, text, maybe, count, flag, instant, oneOf, exact, pull, repository, ordinal, roundId } =
	parser("decision post");

const seat = (value: unknown, what: string): Seat => {
	if (!isObject(value)) return fail(what);
	exact(value, ["harness", "model", "effort"], what);
	return {
		harness: text(value.harness, `${what}'s harness`),
		model: text(value.model, `${what}'s model`),
		effort: text(value.effort, `${what}'s effort`),
	};
};

function actor(value: unknown): DecisionActor {
	if (!isObject(value)) return fail("the actor");
	exact(value, ["role", "harness", "model", "effort", "arm", "cohort"], "the actor");
	return {
		role: oneOf(value.role, ROLES, "the actor's role"),
		...seat({ harness: value.harness, model: value.model, effort: value.effort }, "the actor"),
		arm: maybe(value.arm, "the actor's arm"),
		cohort: maybe(value.cohort, "the actor's cohort"),
	};
}

const integer = (value: unknown, field: string): number => {
	const n = count(value, field);
	return Number.isInteger(n) ? n : fail(field);
};

function load(value: unknown): MaintainerLoad {
	if (!isObject(value)) return fail("the load");
	exact(value, ["prompts", "waiting", "answerMs"], "the load");
	return {
		prompts: integer(value.prompts, "the load's prompts"),
		waiting: integer(value.waiting, "the load's waiting count"),
		answerMs: value.answerMs === null ? null : count(value.answerMs, "the load's answer time"),
	};
}

function dispute(value: unknown): DisputeOutcome {
	if (!isObject(value)) return fail("a dispute");
	exact(value, ["roundId", "finding", "reviewer", "writer", "ruledBy", "sidedWith"], "a dispute");
	return {
		roundId: roundId(value.roundId, "a dispute's round"),
		finding: ordinal(value.finding, "a dispute's finding"),
		reviewer: seat(value.reviewer, "a dispute's reviewer"),
		writer: seat(value.writer, "a dispute's writer"),
		ruledBy: oneOf(value.ruledBy, DISPUTE_RULERS, "a dispute's ruling"),
		sidedWith: oneOf(value.sidedWith, ["writer", "reviewer"] as const, "a dispute's side"),
	};
}

function decisionRecord(value: unknown): DecisionRecord {
	if (!isObject(value)) return fail("a decision");
	exact(
		value,
		[
			"repository",
			"number",
			"session",
			"index",
			"at",
			"title",
			"actor",
			"category",
			"surfaced",
			"recommended",
			"picked",
			"answer",
			"dialogId",
			"outcome",
			"load",
			"disputes",
			"rulesVersion",
		],
		"a decision",
	);
	const record: DecisionRecord = {
		repository: repository(value.repository, "a decision's repository"),
		number: value.number === null ? null : pull(value.number, "a decision's number"),
		session: text(value.session, "a decision's session"),
		index: ordinal(value.index, "a decision's index"),
		at: instant(value.at, "when a decision was made"),
		title: text(value.title, "a decision's title"),
		actor: actor(value.actor),
		category: oneOf(value.category, DECISION_CATEGORIES, "a decision's category"),
		surfaced: flag(value.surfaced, "whether a decision was surfaced"),
		recommended: maybe(value.recommended, "a decision's recommendation"),
		picked: maybe(value.picked, "a decision's pick"),
		answer: value.answer === null ? null : oneOf(value.answer, DECISION_ANSWERS, "a decision's answer"),
		load: load(value.load),
		rulesVersion: text(value.rulesVersion, "a decision's rules version"),
	};
	if (value.dialogId !== undefined) record.dialogId = maybe(value.dialogId, "a decision's dialog");
	if (value.outcome !== undefined)
		record.outcome =
			value.outcome === null ? null : oneOf(value.outcome, DECISION_OUTCOMES, "a decision's outcome");
	if (value.disputes !== undefined) {
		if (!Array.isArray(value.disputes)) return fail("a decision's disputes");
		record.disputes = value.disputes.map(dispute);
	}
	if (
		!record.surfaced &&
		(record.recommended !== null ||
			record.picked !== null ||
			record.answer !== null ||
			(record.dialogId ?? null) !== null ||
			record.load.answerMs !== null)
	)
		fail("an unasked decision has an answer");
	if ((record.category === "review-dispute") !== (record.disputes ?? []).length > 0)
		fail("a decision holds disputes exactly when its category is review-dispute");
	return record;
}

/**
 * A `## Decisions` item `/quest-afk` flagged for `/quest-back`, which rewrites it to `Maintainer:` once settled. Case,
 * spacing, and emphasis are loose, so a near-miss marker still holds its PR.
 */
const AFK_UNSURE = /^[*_]*AFK[ \t]*\(unsure\)/i;

/** How many unsettled `AFK (unsure):` items `body`'s `## Decisions` section holds; any keeps its PR from landing. */
export function afkUnsure(body: string): number {
	return sectionItems(body, "Decisions").filter(({ text }) => AFK_UNSURE.test(text)).length;
}

/** The identity a store replaces a decision by: asked and unasked decisions number apart. */
export const decisionKey = (d: DecisionRecord): string =>
	JSON.stringify([d.repository, d.actor.harness, d.session, d.surfaced, d.index]);

/** A decision post's body, failing whole on any malformed decision or one sent twice. */
export function parseDecisions(value: unknown): DecisionUpload {
	if (!isObject(value)) return fail("the post is not an object");
	exact(value, ["decisions"], "the post");
	if (!Array.isArray(value.decisions)) return fail("the post has no decision list");
	const decisions = value.decisions.map(decisionRecord);
	const keys = decisions.map(decisionKey);
	if (new Set(keys).size !== keys.length) fail("the post holds a decision twice");
	return { decisions };
}
