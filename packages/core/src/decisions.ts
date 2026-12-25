import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { ROLES } from "./record";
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

const actor = s.object({
	role: s.enum(ROLES),
	harness: s.text,
	model: s.text,
	effort: s.text,
	arm: s.nullable(s.text),
	cohort: s.nullable(s.text),
});

/** Who proposed a decision, and under which experiment arm and cohort it ran, null where none applied. */
export type DecisionActor = Infer<typeof actor>;

const load = s.object({
	/** The prompts the deciding session has put to the maintainer on the PR so far, this one included. */
	prompts: s.whole,
	/** The `## Waiting` items open on the PR. */
	waiting: s.whole,
	/** Milliseconds from asking to the answer; null for a decision nobody was asked. */
	answerMs: s.nullable(s.count),
});

/** The maintainer's load when it was decided, so an agreement rate never hides rubber-stamping or prompt volume. */
export type MaintainerLoad = Infer<typeof load>;

const decision = s.object({
	repository: s.repository,
	/** The PR it concerns, null for one made before a PR existed. */
	number: s.nullable(s.ordinal),
	/** The deciding session, its harness's own ID, and the decision's place in it, from 1. */
	session: s.text,
	index: s.ordinal,
	/** When it was decided, ISO 8601 UTC. */
	at: s.instant,
	/** One line saying what was decided, so an audit can match it to the PR's `## Decisions`. */
	title: s.text,
	actor,
	category: s.enum(DECISION_CATEGORIES),
	/** Whether it was put to the maintainer for approval, rather than made unasked. */
	surfaced: s.boolean,
	/** The options the agent recommended and the person picked, as a prompt labels them; null where unasked. */
	recommended: s.nullable(s.text),
	picked: s.nullable(s.text),
	/** Null for a decision nobody was asked or has not answered yet. */
	answer: s.nullable(s.enum(DECISION_ANSWERS)),
	/**
	 * The prompt that asked it, shared by every question batched into that prompt so their one wait counts once; null or
	 * absent where its sender names none.
	 */
	dialogId: s.optional(s.nullable(s.text)),
	load,
	/** The rules the actor ran under, as its sender names them. */
	rulesVersion: s.text,
});

/**
 * One decision. A resend under the same repository, actor harness, session, surfacing, and index replaces it, so a
 * session's asked and unasked decisions each number from 1 without replacing the other's.
 */
export type DecisionRecord = Infer<typeof decision>;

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

const upload = s.object({
	decisions: s.array(
		s.refine(decision, ({ surfaced, recommended, picked, answer, dialogId = null, load }, at) => {
			if (!surfaced && [recommended, picked, answer, dialogId, load.answerMs].some((each) => each !== null))
				at.fail("has an answer though it was never asked");
		}),
		{ unique: decisionKey },
	),
});

/** What `quest` posts at once: its decisions. */
export type DecisionUpload = Infer<typeof upload>;

/** A decision post's body, failing whole on any malformed decision or one sent twice. */
export const parseDecisions = (value: unknown): DecisionUpload => parse(upload, value, "decision post");
