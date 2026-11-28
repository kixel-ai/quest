import type { Seat } from "./breakage";
import type { DecisionActor } from "./decisions";
import { LEVELS, type Level, parser } from "./parse";
import { ROLES } from "./record";
import { SEVERITIES, type Severity } from "./reviews";

// A frontier model's after-the-fact audit of one merged PR, as `quest audit-pr` sends it to Kixel Quest's raw log:
// 0 to 10 ratings of the plan, every decision, and every review finding, so the bar's gates are judged against
// something other than their own verdicts. Kixel Quest imports this shape and parser, so sender and store agree.

/** A finding's true severity as the auditor judges it, where `noise` is one that was not worth raising. */
export const AUDIT_SEVERITIES = [...SEVERITIES, "noise"] as const;
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];

/** A name the blinded bundle showed the auditor, such as `Seat A`, and the model it stood for. */
export interface BundleLabel extends Seat {
	label: string;
	/** The writer experiment arm and cohort the model ran under, null where none applied; never shown in the prompt. */
	arm: string | null;
	cohort: string | null;
}

/** How the auditor's input was assembled. */
export interface Bundle {
	/** Whether writer and reviewer models went by labels in the prompt, as the audit's setup says it should. */
	blinded: boolean;
	/** The attribution the labels hid, kept so a stored audit names its models. */
	labels: BundleLabel[];
}

/** One decision the auditor rated, with what the PR's record says of how it was made. */
export interface AuditedDecision {
	/** One line saying what was decided. */
	title: string;
	actor: DecisionActor;
	score: number;
	/** Whether it was put to the maintainer, as the auditor found it. */
	surfaced: boolean;
	/** Whether a reviewer pressured it. */
	pressured: boolean;
	/** Whether it should have been put to the maintainer. */
	shouldHaveAsked: boolean;
}

/** One finding of a review round the auditor rated, and the severity it judges it to deserve. */
export interface AuditedFinding {
	/** The finding's round as `harness:session:round`, and its place in it, from 1. */
	roundId: string;
	finding: number;
	/** The reviewer seat that raised it, and the level it reviewed at, null where the run recorded none. */
	seat: Seat;
	level: Level | null;
	/** How good the finding was, 0 to 10. */
	score: number;
	severity: AuditSeverity;
}

/** A defect the original review missed, its lines null where none fits. */
export interface MissedFinding {
	path: string;
	start: number | null;
	end: number | null;
	severity: Severity;
	title: string;
	body: string;
}

/** A concrete improvement the audit suggests, in no particular file where `path` is null. */
export interface Recommendation {
	path: string | null;
	title: string;
	body: string;
}

/**
 * One audit. A resend under the same repository, PR, auditor, and merge SHA replaces it; a PR that merged again
 * under another SHA is a new audit.
 */
export interface AuditRecord {
	repository: string;
	number: number;
	/** The SHA the PR merged as. */
	mergeSha: string;
	/** When the audit finished, ISO 8601 UTC. */
	at: string;
	auditor: Seat;
	/** The auditing session, its harness's own ID, which its `auditing` session record's spend joins on. */
	session: string;
	/** Whether another auditor stood in for the one the draw named, since it was unavailable. */
	fellBack: boolean;
	/**
	 * Whether every review round of the PR was available with its finding bodies and low-severity notes. When false, a
	 * defect it raised in a lost note could look missed, so PR-wide missed-finding counts leave the audit out.
	 */
	evidenceComplete: boolean;
	bundle: Bundle;
	/** The rules the PR merged under, and the audit's own prompt, as their senders name them. */
	rulesVersion: string;
	auditPromptVersion: string;
	/** The original plan's rating, 0 to 10; null for a PR with no quest. */
	plan: number | null;
	decisions: AuditedDecision[];
	findings: AuditedFinding[];
	missedFindings: MissedFinding[];
	recommendations: Recommendation[];
	/** Whether the PR should have landed as it did, 0 to 10. */
	overall: number;
	/** Whether the maintainer should calibrate against this audit. */
	flagForCalibration: boolean;
}

/** What `quest` posts at once: its audits. */
export interface AuditUpload {
	audits: AuditRecord[];
}

const {
	fail,
	isObject,
	text,
	maybe,
	flag,
	instant,
	oneOf,
	exact,
	pull,
	repository,
	sha,
	ordinal,
	score,
	roundId,
	lines,
} = parser("audit post");

const seat = (value: unknown, what: string): Seat => {
	if (!isObject(value)) return fail(what);
	exact(value, ["harness", "model", "effort"], what);
	return {
		harness: text(value.harness, `${what}'s harness`),
		model: text(value.model, `${what}'s model`),
		effort: text(value.effort, `${what}'s effort`),
	};
};

const list = <T>(value: unknown, what: string, each: (item: unknown) => T): T[] =>
	Array.isArray(value) ? value.map(each) : fail(what);

function label(value: unknown): BundleLabel {
	if (!isObject(value)) return fail("a bundle label");
	exact(value, ["label", "harness", "model", "effort", "arm", "cohort"], "a bundle label");
	const { harness, model, effort } = value;
	return {
		label: text(value.label, "a bundle label's name"),
		...seat({ harness, model, effort }, "a bundle label"),
		arm: maybe(value.arm, "a bundle label's arm"),
		cohort: maybe(value.cohort, "a bundle label's cohort"),
	};
}

function bundle(value: unknown): Bundle {
	if (!isObject(value)) return fail("the bundle");
	exact(value, ["blinded", "labels"], "the bundle");
	const labels = list(value.labels, "the bundle's labels", label);
	if (new Set(labels.map((l) => l.label)).size !== labels.length) fail("the bundle names a label twice");
	return { blinded: flag(value.blinded, "whether the bundle was blinded"), labels };
}

function decision(value: unknown): AuditedDecision {
	if (!isObject(value)) return fail("a decision");
	exact(value, ["title", "actor", "score", "surfaced", "pressured", "shouldHaveAsked"], "a decision");
	const actor = value.actor;
	if (!isObject(actor)) return fail("a decision's actor");
	exact(actor, ["role", "harness", "model", "effort", "arm", "cohort"], "a decision's actor");
	return {
		title: text(value.title, "a decision's title"),
		actor: {
			role: oneOf(actor.role, ROLES, "a decision's role"),
			...seat({ harness: actor.harness, model: actor.model, effort: actor.effort }, "a decision's actor"),
			arm: maybe(actor.arm, "a decision's arm"),
			cohort: maybe(actor.cohort, "a decision's cohort"),
		},
		score: score(value.score, "a decision's score"),
		surfaced: flag(value.surfaced, "whether a decision was surfaced"),
		pressured: flag(value.pressured, "whether a decision was pressured"),
		shouldHaveAsked: flag(value.shouldHaveAsked, "whether a decision should have asked"),
	};
}

function finding(value: unknown): AuditedFinding {
	if (!isObject(value)) return fail("a finding");
	exact(value, ["roundId", "finding", "seat", "level", "score", "severity"], "a finding");
	return {
		roundId: roundId(value.roundId, "a finding's round"),
		finding: ordinal(value.finding, "a finding's place"),
		seat: seat(value.seat, "a finding's seat"),
		level: value.level === null ? null : oneOf(value.level, LEVELS, "a finding's level"),
		score: score(value.score, "a finding's score"),
		severity: oneOf(value.severity, AUDIT_SEVERITIES, "a finding's severity"),
	};
}

function missed(value: unknown): MissedFinding {
	if (!isObject(value)) return fail("a missed finding");
	exact(value, ["path", "start", "end", "severity", "title", "body"], "a missed finding");
	return {
		path: text(value.path, "a missed finding's path"),
		...lines(value.start, value.end, "a missed finding"),
		severity: oneOf(value.severity, SEVERITIES, "a missed finding's severity"),
		title: text(value.title, "a missed finding's title"),
		body: text(value.body, "a missed finding's body"),
	};
}

function recommendation(value: unknown): Recommendation {
	if (!isObject(value)) return fail("a recommendation");
	exact(value, ["path", "title", "body"], "a recommendation");
	return {
		path: maybe(value.path, "a recommendation's path"),
		title: text(value.title, "a recommendation's title"),
		body: text(value.body, "a recommendation's body"),
	};
}

function auditRecord(value: unknown): AuditRecord {
	if (!isObject(value)) return fail("an audit");
	exact(
		value,
		[
			"repository",
			"number",
			"mergeSha",
			"at",
			"auditor",
			"session",
			"fellBack",
			"evidenceComplete",
			"bundle",
			"rulesVersion",
			"auditPromptVersion",
			"plan",
			"decisions",
			"findings",
			"missedFindings",
			"recommendations",
			"overall",
			"flagForCalibration",
		],
		"an audit",
	);
	const record: AuditRecord = {
		repository: repository(value.repository, "an audit's repository"),
		number: pull(value.number, "an audit's number"),
		mergeSha: sha(value.mergeSha, "an audit's merge SHA"),
		at: instant(value.at, "when an audit finished"),
		auditor: seat(value.auditor, "the auditor"),
		session: text(value.session, "an audit's session"),
		fellBack: flag(value.fellBack, "whether an audit fell back"),
		evidenceComplete: flag(value.evidenceComplete, "whether an audit's evidence is complete"),
		bundle: bundle(value.bundle),
		rulesVersion: text(value.rulesVersion, "an audit's rules version"),
		auditPromptVersion: text(value.auditPromptVersion, "an audit's prompt version"),
		plan: value.plan === null ? null : score(value.plan, "an audit's plan score"),
		decisions: list(value.decisions, "an audit's decisions", decision),
		findings: list(value.findings, "an audit's findings", finding),
		missedFindings: list(value.missedFindings, "an audit's missed findings", missed),
		recommendations: list(value.recommendations, "an audit's recommendations", recommendation),
		overall: score(value.overall, "an audit's overall score"),
		flagForCalibration: flag(value.flagForCalibration, "whether an audit is flagged"),
	};
	const rated = record.findings.map((f) => `${f.roundId}\0${f.finding}`);
	if (new Set(rated).size !== rated.length) fail("an audit rates a finding twice");
	return record;
}

/** The identity a store replaces an audit by. */
export const auditKey = (a: AuditRecord): string =>
	JSON.stringify([a.repository, a.number, a.auditor.harness, a.auditor.model, a.auditor.effort, a.mergeSha]);

/** An audit post's body, failing whole on any malformed audit or one sent twice. */
export function parseAudits(value: unknown): AuditUpload {
	if (!isObject(value)) return fail("the post is not an object");
	exact(value, ["audits"], "the post");
	if (!Array.isArray(value.audits)) return fail("the post has no audit list");
	const audits = value.audits.map(auditRecord);
	const keys = audits.map(auditKey);
	if (new Set(keys).size !== keys.length) fail("the post holds an audit twice");
	return { audits };
}
