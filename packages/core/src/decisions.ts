import { parser } from "@kixel-ai/quest-protocol/parse";
import type { Seat } from "./breakage";
import { ROLES, type Role } from "./record";
import { sectionItems } from "./review";

// A decision an agent made or surfaced, and how it landed, as `quest` sends it to Kixel Quest's raw log beside the
// session records: the evidence behind removing a gate, so each carries who proposed it, whether a person saw it, and
// what the person did. Kixel Quest imports this shape and parser, so sender and store agree.

/**
 * What a decision was about, by the cheapest gate that could review it. `import` is issue triage, `takeover` another
 * session's or author's PR, `pr-close` closing a PR unlanded, `maintainer-action` a step only the maintainer can take,
 * `pr-decision` a choice inside one PR, `quest-waiting` a choice a quest file holds, and `scope` whatever is left.
 */
export const DECISION_CATEGORIES = [
	"plan",
	"import",
	"takeover",
	"pr-close",
	"quest-drop",
	"quest-waiting",
	"maintainer-action",
	"pr-decision",
	"architecture",
	"public-api",
	"scope",
	"review-accept",
	"follow-up",
	"merge-pick",
	"local-choice",
] as const;
export type DecisionCategory = (typeof DECISION_CATEGORIES)[number];

/** How the maintainer answered a surfaced decision: agreed with the recommendation, picked another option, or typed their own. */
export const DECISION_ANSWERS = ["agreed", "other-option", "override"] as const;
export type DecisionAnswer = (typeof DECISION_ANSWERS)[number];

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
	load: MaintainerLoad;
	/** The rules the actor ran under, as its sender names them. */
	rulesVersion: string;
}

/** What `quest` posts at once: its decisions. */
export interface DecisionUpload {
	decisions: DecisionRecord[];
}

const { fail, isObject, text, maybe, count, flag, instant, oneOf, exact, pull, repository, ordinal } =
	parser("decision post");

function actor(value: unknown): DecisionActor {
	if (!isObject(value)) return fail("the actor");
	exact(value, ["role", "harness", "model", "effort", "arm", "cohort"], "the actor");
	return {
		role: oneOf(value.role, ROLES, "the actor's role"),
		harness: text(value.harness, "the actor's harness"),
		model: text(value.model, "the actor's model"),
		effort: text(value.effort, "the actor's effort"),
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
			"load",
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
	if (
		!record.surfaced &&
		(record.recommended !== null ||
			record.picked !== null ||
			record.answer !== null ||
			(record.dialogId ?? null) !== null ||
			record.load.answerMs !== null)
	)
		fail("an unasked decision has an answer");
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
