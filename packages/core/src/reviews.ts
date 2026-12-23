import { storedSize, TIERS, type Tier } from "@kixel-ai/quest-protocol/constants";
import { SIZES, type Size } from "./doc";

export { TIERS, type Tier } from "@kixel-ai/quest-protocol/constants";

import { parser } from "@kixel-ai/quest-protocol/parse";

// A review post, `POST /reviews` on Kixel Quest: what one `quest review` run settled on a PR's head, and the outcomes
// of its findings as later rounds settle them. Kixel Quest imports this shape and parser, so sender and store agree.

/** A reviewing seat's role: the rung's pick, the shadow one effort away that gates nothing, or a multi-seat rung's second or third. */
export const SEATS = ["pick", "shadow", "second", "third"] as const;
export type SeatRole = (typeof SEATS)[number];

/** How severe a local reviewer judged a finding. */
export const SEVERITIES = ["high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

/**
 * How a run left its head, as its `quest review` status attests it: every gating reviewer passed it, none ran since it
 * is low risk, the maintainer accepted the open findings, or findings are still open, which reviews nothing.
 */
export const RUN_OUTCOMES = ["passed", "passed with no local reviewer", "findings accepted", "findings open"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** How a posted finding settled, including when a later round or a new session replaced it. */
export const SETTLED = ["fixed", "refuted", "deferred", "superseded"] as const;
export type Settled = (typeof SETTLED)[number];

/** One finding a round raised, its lines null where none fits. */
export interface PostedFinding {
	path: string;
	start: number | null;
	end: number | null;
	severity: Severity;
	title: string;
	/** The finding's full text; absent on a round posted before bodies were, never `""`. */
	body?: string;
}

/** One reviewing seat's round on the run's head. */
export interface PostedRound {
	harness: string;
	model: string;
	effort: string;
	seat: SeatRole;
	/** The reviewing session, its harness's own ID. */
	session: string;
	/** Its place in the session, from 1. */
	round: number;
	/** How ready the head is to land, 0 to 10; null only on a round from before scores, as a backfill sends. */
	score: number | null;
	/** The score's one-sentence reason, null exactly when the score is. */
	rationale: string | null;
	findings: PostedFinding[];
	/** The low-severity notes the round left beside its findings, which gate nothing; absent on a round posted before notes were. */
	notes?: PostedFinding[];
}

/** How the tiebreaker rules on a disputed finding. */
export const RULINGS = ["uphold", "dismiss"] as const;
export type RulingVerdict = (typeof RULINGS)[number];

/** A model that took part in a dispute, as its harness names it. */
export interface PostedModel {
	harness: string;
	model: string;
	effort: string;
}

/** The tiebreaker's ruling on a peer-refuted finding, and the model that ruled. */
export interface PostedRuling extends PostedModel {
	/** The tiebreaker's session. */
	session: string;
	verdict: RulingVerdict;
	/** Whether the finding, if real, is a loss nothing undoes, which only the maintainer may dismiss. */
	irreversible: boolean;
	/** Whether the ruling closed the finding as refuted. A dismissal can be advisory. */
	closed?: boolean;
	reason: string;
}

/**
 * A finding someone refuted: the writer, with its reviewer's reply, or the peer seat, which a
 * tiebreaker may then rule on. At least one refutation is present.
 */
export interface PostedDispute {
	/** The disputed finding's round as `harness:session:round`, as {@link FindingOutcome} names it. */
	roundId: string;
	/** The finding's place in that round, from 1. */
	finding: number;
	path: string;
	start: number | null;
	end: number | null;
	title: string;
	body: string;
	/** The writer's refutation and the reviewer's reply to it; null where the writer refuted nothing. */
	writer: { refutation: string; reviewerReply: string } | null;
	/** The peer seat's refutation and the model that made it, its session null where none was reported. */
	peer: (PostedModel & { session: string | null; refutation: string }) | null;
	/** The tiebreaker's ruling on the peer's refutation; null where none ruled. */
	ruling: PostedRuling | null;
}

/** The risk tiers an older `quest` classified heads at, from least risk to most, which Kixel Quest still reads. */

/**
 * The head's risk tier before and after review, and the model that classified it, null when a path or default set it,
 * as an older `quest` posted it.
 */
export interface PostedRisk {
	tier: Tier;
	reason: string;
	/** The classifier's own tier, lower when a reviewer raised it. */
	classified: Tier;
	classifier: { harness: string; model: string; effort: string; session: string } | null;
	/**
	 * The base's risk file the classifier read: 12 hex characters of its blob, or `none`.
	 * Null where a run does not say, which Kixel Quest counts as it always has; the post may leave the field out.
	 */
	riskFile: string | null;
}

/** Who accepted a `findings accepted` run: the maintainer via `--accept` or the in-review advisor. */
export const ACCEPTED_BY = ["maintainer", "advisor"] as const;
export type AcceptedBy = (typeof ACCEPTED_BY)[number];

/** What every `quest review` run on a PR's head holds, whether its seats reviewed the head or it carries an earlier pass. */
interface RunFields {
	authorAccess?: "write" | "read";
	changedCodeowners?: boolean;
	changedGithub?: boolean;
	changedRules?: boolean;
	decisions?: (Required<Omit<PostedFinding, "severity">> & { seats: SeatRole[] })[];
	/** Status IDs whose decision list this run explicitly carries forward. */
	coveredStatuses?: string[];
	repository: string;
	number: number;
	head: string;
	/** The base branch, and the merge base the run diffed the head from. */
	base: { ref: string; sha: string };
	/** Present only on a run an older `quest` posted, since `quest` classifies no risk tier. */
	risk?: PostedRisk;
	outcome: RunOutcome;
	/** Present only on `findings accepted` runs; omitted by older CLIs, which read as `"maintainer"`. */
	acceptedBy?: AcceptedBy;
	// The calibration fields below are absent on a run posted before they were, which Kixel Quest's replay of its raw
	// log reads; one present is strict, `null` included. Unlike `riskFile`, an absent one is never read as `null`.
	/** The rules the run reviewed under, as its sender names them. */
	rulesVersion?: string;
	/**
	 * The id GitHub gave the `quest review` status the run set on its head before posting, which orders one person's
	 * rounds in a seat across hosts; absent where the run set none, so nothing infers what it replaced.
	 */
	order?: number;
	/**
	 * GitHub node ID of the review status. An acceptance checkpoint requires this ID.
	 * If the head moved, the reviewed run and its carry share the status set on the moved head.
	 * The carry identifies that head and its base. Only the reviewed run holds the checkpoint.
	 */
	status?: string;
}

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

/** A run whose seats reviewed its head: each seat's round (empty only on an older quest's low-tier runs). */
export interface ReviewedRun extends RunFields {
	rounds: PostedRound[];
	/** The level the run reviewed at. */
	level?: Size;
	disputes?: PostedDispute[];
	checkpoint?: PostedCheckpoint;
	/** The level's second reviewer, when the run never started it since the first left no finding open. */
	unneeded?: PostedModel;
}

/**
 * A carried run, which ran no reviewer: its head carries the pass of an earlier reviewed head, so it holds
 * no rounds, and its outcome and risk are that review's.
 */
export interface CarriedRun extends RunFields {
	outcome: Exclude<RunOutcome, "findings open">;
	rounds: [];
	carried: PostedCarry;
}

/** One `quest review` run on a PR's head; `"carried" in run` tells a carried run from a reviewed one. */
export type ReviewRun = ReviewedRun | CarriedRun;

/** The reviewed head a carried run's pass comes from, and why the writer found the edits since too trivial to review. */
export interface PostedCarry {
	from: string;
	reason: string;
}

/** A posted finding on a PR, by its round's harness, session and number and its place in the round, from 1. */
export interface FindingRef {
	harness: string;
	session: string;
	round: number;
	finding: number;
}

/** A posted finding's outcome, naming it by its round's session and number and its place in the round, from 1. */
export interface FindingOutcome extends FindingRef {
	repository: string;
	number: number;
	outcome: Settled;
	reason: string;
	/**
	 * The finding on the same PR that a later round carried this superseded one into, so a ruling on this one follows
	 * it; absent on any other outcome, and on a supersession that dropped the finding.
	 */
	carriedTo?: FindingRef;
}

/**
 * What `quest review` posts at once: its runs, all on PRs of the one repository whose GitHub ID it carries, as the
 * sender resolved its name, and the outcomes it settled.
 */
export interface ReviewUpload {
	repositoryId: number;
	runs: ReviewRun[];
	outcomes: FindingOutcome[];
}

/** A review post as the legacy Worker takes it, which predates repository IDs. */
export type WorkerReviewUpload = Omit<ReviewUpload, "repositoryId">;

const review = parser("review post");

// A round's id joins its harness, session, and number with colons, so a harness holding one would make two ids alike.
const harness = (value: unknown, field: string): string => {
	const name = review.text(value, field);
	return name.includes(":") ? review.fail(`${field} holds a colon`) : name;
};

const { sha, ordinal, score: rating } = review;

function postedFinding(value: unknown): PostedFinding {
	const { fail, isObject, text, oneOf, exact, lines } = review;
	if (!isObject(value)) return fail("a finding");
	exact(value, ["path", "start", "end", "severity", "title", "body"], "a finding");
	const finding: PostedFinding = {
		path: text(value.path, "a finding's path"),
		...lines(value.start, value.end, "a finding"),
		severity: oneOf(value.severity, SEVERITIES, "a finding's severity"),
		title: text(value.title, "a finding's title"),
	};
	if (value.body !== undefined) finding.body = text(value.body, "a finding's body");
	return finding;
}

function postedModel(value: Record<string, unknown>, field: string): PostedModel {
	const { text } = review;
	return {
		harness: harness(value.harness, `${field}'s harness`),
		model: text(value.model, `${field}'s model`),
		effort: text(value.effort, `${field}'s effort`),
	};
}

function postedDispute(value: unknown): PostedDispute {
	const { fail, isObject, text, oneOf, exact, flag, lines, roundId } = review;
	if (!isObject(value)) return fail("a dispute");
	exact(
		value,
		["roundId", "finding", "path", "start", "end", "title", "body", "writer", "peer", "ruling"],
		"a dispute",
	);
	let writer: PostedDispute["writer"] = null;
	if (value.writer !== null) {
		const w = value.writer;
		if (!isObject(w)) return fail("a dispute's writer");
		exact(w, ["refutation", "reviewerReply"], "a dispute's writer");
		writer = {
			refutation: text(w.refutation, "a dispute's writer refutation"),
			reviewerReply: text(w.reviewerReply, "a dispute's reviewer reply"),
		};
	}
	let peer: PostedDispute["peer"] = null;
	if (value.peer !== null) {
		const p = value.peer;
		if (!isObject(p)) return fail("a dispute's peer");
		exact(p, ["harness", "model", "effort", "session", "refutation"], "a dispute's peer");
		peer = {
			...postedModel(p, "a dispute's peer"),
			session: p.session === null ? null : text(p.session, "a dispute's peer session"),
			refutation: text(p.refutation, "a dispute's peer refutation"),
		};
	}
	let ruling: PostedDispute["ruling"] = null;
	if (value.ruling !== null) {
		const r = value.ruling;
		if (!isObject(r)) return fail("a dispute's ruling");
		exact(
			r,
			["harness", "model", "effort", "session", "verdict", "irreversible", "closed", "reason"],
			"a dispute's ruling",
		);
		ruling = {
			...postedModel(r, "a dispute's ruling"),
			session: text(r.session, "a dispute's ruling session"),
			verdict: oneOf(r.verdict, RULINGS, "a dispute's ruling verdict"),
			irreversible: flag(r.irreversible, "a dispute's ruling irreversibility"),
			reason: text(r.reason, "a dispute's ruling reason"),
		};
		if (r.closed !== undefined) ruling.closed = flag(r.closed, "a dispute's ruling closure");
	}
	if (writer === null && peer === null) fail("a dispute names no refutation");
	// The tiebreaker rules only on what a peer refuted.
	if (ruling !== null && peer === null) fail("a dispute's ruling has no peer refutation");
	return {
		roundId: roundId(value.roundId, "a dispute's round"),
		finding: ordinal(value.finding, "a dispute's finding"),
		path: text(value.path, "a dispute's path"),
		...lines(value.start, value.end, "a dispute"),
		title: text(value.title, "a dispute's title"),
		body: text(value.body, "a dispute's body"),
		writer,
		peer,
		ruling,
	};
}

function postedRound(value: unknown): PostedRound {
	const { fail, isObject, text, oneOf, exact } = review;
	if (!isObject(value)) return fail("a round");
	exact(
		value,
		["harness", "model", "effort", "seat", "session", "round", "score", "rationale", "findings", "notes"],
		"a round",
	);
	const score = value.score === null ? null : rating(value.score, "a round's score");
	const rationale = value.rationale === null ? null : text(value.rationale, "a round's rationale");
	if ((score === null) !== (rationale === null)) fail("a round's score and rationale go together");
	if (!Array.isArray(value.findings)) return fail("a round's findings");
	if (value.notes !== undefined && !Array.isArray(value.notes)) return fail("a round's notes");
	const round: PostedRound = {
		harness: harness(value.harness, "a round's harness"),
		model: text(value.model, "a round's model"),
		effort: text(value.effort, "a round's effort"),
		seat: oneOf(value.seat, SEATS, "a round's seat"),
		session: text(value.session, "a round's session"),
		round: ordinal(value.round, "a round's number"),
		score,
		rationale,
		findings: value.findings.map(postedFinding),
	};
	if (value.notes !== undefined) {
		round.notes = value.notes.map(postedFinding);
		if (round.notes.some((n) => n.severity !== "low")) fail("a round's note is not low severity");
	}
	return round;
}

function postedRisk(value: unknown): PostedRisk {
	const { fail, isObject, text, oneOf, exact } = review;
	if (!isObject(value)) return fail("the risk");
	// A `quest` before the `## Low` list still sends the class its classifier named, which counts for nothing now.
	exact(value, ["tier", "reason", "classified", "class", "classifier", "riskFile"], "the risk");
	const named = value.riskFile ?? null;
	const file =
		named === null || (typeof named === "string" && /^(?:[0-9a-f]{12}|none)$/.test(named))
			? named
			: fail("the risk file is not 12 hex characters or none");
	let classifier: PostedRisk["classifier"] = null;
	if (value.classifier !== null) {
		const c = value.classifier;
		if (!isObject(c)) return fail("the classifier");
		exact(c, ["harness", "model", "effort", "session"], "the classifier");
		classifier = {
			harness: text(c.harness, "the classifier's harness"),
			model: text(c.model, "the classifier's model"),
			effort: text(c.effort, "the classifier's effort"),
			session: text(c.session, "the classifier's session"),
		};
	}
	return {
		tier: oneOf(value.tier, TIERS, "the tier"),
		reason: text(value.reason, "the risk's reason"),
		classified: oneOf(value.classified, TIERS, "the classified tier"),
		classifier,
		riskFile: file,
	};
}

/** Parse a flagged choice in an upload or a forge response. */
export function parseReviewDecision(d: unknown, strict = true): NonNullable<ReviewRun["decisions"]>[number] {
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

function reviewRun(value: unknown): ReviewRun {
	const { fail, isObject, text, oneOf, exact, pull, repository } = review;
	if (!isObject(value)) return fail("a run");
	exact(
		value,
		[
			"repository",
			"number",
			"head",
			"base",
			"risk",
			"outcome",
			"rounds",
			"level",
			"disputes",
			"checkpoint",
			"unneeded",
			"authorAccess",
			"changedCodeowners",
			"changedGithub",
			"changedRules",
			"decisions",
			"coveredStatuses",
			"rulesVersion",
			"order",
			"status",
			"carried",
			"acceptedBy",
		],
		"a run",
	);
	const base = value.base;
	if (!isObject(base)) return fail("a run's base");
	exact(base, ["ref", "sha"], "a run's base");
	if (!Array.isArray(value.rounds)) return fail("a run's rounds");
	const fields: RunFields = {
		repository: repository(value.repository, "a run's repository"),
		number: pull(value.number, "a run's number"),
		head: sha(value.head, "a run's head"),
		base: { ref: text(base.ref, "a run's base branch"), sha: sha(base.sha, "a run's merge base") },
		outcome: oneOf(value.outcome, RUN_OUTCOMES, "a run's outcome"),
	};
	if (value.authorAccess !== undefined)
		fields.authorAccess = oneOf(value.authorAccess, ["write", "read"] as const, "author access");
	for (const key of ["changedCodeowners", "changedGithub", "changedRules"] as const)
		if (value[key] !== undefined) fields[key] = review.flag(value[key], key);
	if (value.decisions !== undefined) {
		if (!Array.isArray(value.decisions)) return fail("a run's decisions");
		fields.decisions = value.decisions.map((d: unknown) => parseReviewDecision(d));
	}
	if (value.coveredStatuses !== undefined) {
		if (value.decisions === undefined) return fail("a run's covered statuses require decisions");
		if (!Array.isArray(value.coveredStatuses)) return fail("a run's covered statuses");
		const statuses = value.coveredStatuses.map((status: unknown) => text(status, "a run's covered status"));
		if (new Set(statuses).size !== statuses.length) return fail("a run repeats a covered status");
		fields.coveredStatuses = statuses;
	}
	if (value.risk !== undefined) fields.risk = postedRisk(value.risk);
	if (value.rulesVersion !== undefined) fields.rulesVersion = text(value.rulesVersion, "a run's rules version");
	if (value.order !== undefined) fields.order = ordinal(value.order, "a run's order");
	if (value.status !== undefined) fields.status = text(value.status, "a run's status");
	if (value.acceptedBy !== undefined) {
		if (fields.outcome !== "findings accepted") fail("only an accepted run names who accepted it");
		fields.acceptedBy = oneOf(value.acceptedBy, ACCEPTED_BY, "a run's acceptedBy");
	}
	if (fields.outcome === "passed with no local reviewer" && fields.risk?.tier !== "low")
		fail("only a low head passes with no local reviewer");
	if (value.carried !== undefined) return carriedRun(fields, value);
	const run: ReviewedRun = { ...fields, rounds: value.rounds.map(postedRound) };
	if (value.checkpoint !== undefined) {
		if (run.outcome === "findings accepted" && !run.status) fail("an acceptance checkpoint needs its status");
		if (run.outcome === "passed with no local reviewer") fail("a run without reviewers holds a checkpoint");
		run.checkpoint = parseCheckpoint(value.checkpoint);
		// A retry can reuse a seat. An acceptance, however, must await its own status.
		if (run.outcome === "findings accepted" && run.checkpoint.answered) {
			const answered = new Set(run.checkpoint.answered);
			if (run.rounds.some((r) => answered.has(`${r.harness}:${r.session}:${r.round}`)))
				fail("an acceptance checkpoint cannot answer its own turns");
		}
	}
	if (value.level !== undefined) run.level = oneOf(storedSize(value.level), SIZES, "a run's level");
	if (value.disputes !== undefined) {
		if (!Array.isArray(value.disputes)) return fail("a run's disputes");
		run.disputes = value.disputes.map(postedDispute);
	}
	if (value.unneeded !== undefined) {
		const u = value.unneeded;
		if (!isObject(u)) return fail("a run's unneeded reviewer");
		exact(u, ["harness", "model", "effort"], "a run's unneeded reviewer");
		if (run.rounds.some((r) => r.seat === "second")) fail("a run's unneeded reviewer holds a round");
		run.unneeded = postedModel(u, "a run's unneeded reviewer");
	}
	const gating = run.rounds.filter((r) => r.seat !== "shadow");
	if ((run.outcome === "passed with no local reviewer") !== (gating.length === 0))
		fail("a run passes with no local reviewer exactly when no gating seat ran");
	const rounds = new Set(run.rounds.map((r) => `${r.harness}\0${r.session}\0${r.round}`));
	if (rounds.size !== run.rounds.length) fail("a run holds a round twice");
	return run;
}

// A carry runs no reviewer: it repeats an earlier head's pass, so it holds nothing of a review of its own.
function carriedRun(fields: RunFields, value: Record<string, unknown>): CarriedRun {
	const { fail, isObject, text, exact } = review;
	const c = value.carried;
	if (!isObject(c)) return fail("a run's carry");
	exact(c, ["from", "reason"], "a run's carry");
	const carried = { from: sha(c.from, "a carry's reviewed head"), reason: text(c.reason, "a carry's reason") };
	if (carried.from === fields.head) fail("a run carries its own head");
	if ((value.rounds as unknown[]).length > 0) fail("a carried run holds rounds");
	if (value.checkpoint !== undefined) fail("a carried run holds a checkpoint");
	if (value.disputes !== undefined) fail("a carried run holds disputes");
	if (value.unneeded !== undefined) fail("a carried run names an unneeded reviewer");
	if (value.level !== undefined) fail("a carried run names a review level");
	const { outcome } = fields;
	if (outcome === "findings open") return fail("a carried run has findings open");
	return { ...fields, outcome, rounds: [], carried };
}

function findingOutcome(value: unknown): FindingOutcome {
	const { fail, isObject, text, oneOf, exact, pull, repository } = review;
	if (!isObject(value)) return fail("an outcome");
	exact(
		value,
		["repository", "number", "harness", "session", "round", "finding", "outcome", "reason", "carriedTo"],
		"an outcome",
	);
	const outcome: FindingOutcome = {
		repository: repository(value.repository, "an outcome's repository"),
		number: pull(value.number, "an outcome's number"),
		harness: harness(value.harness, "an outcome's harness"),
		session: text(value.session, "an outcome's session"),
		round: ordinal(value.round, "an outcome's round"),
		finding: ordinal(value.finding, "an outcome's finding"),
		outcome: oneOf(value.outcome, SETTLED, "an outcome"),
		reason: text(value.reason, "an outcome's reason"),
	};
	if (value.carriedTo === undefined) return outcome;
	if (outcome.outcome !== "superseded") return fail("only a superseded outcome names what carried it");
	const to = value.carriedTo;
	if (!isObject(to)) return fail("an outcome's carrier");
	exact(to, ["harness", "session", "round", "finding"], "an outcome's carrier");
	return {
		...outcome,
		carriedTo: {
			harness: harness(to.harness, "a carrier's harness"),
			session: text(to.session, "a carrier's session"),
			round: ordinal(to.round, "a carrier's round"),
			finding: ordinal(to.finding, "a carrier's finding"),
		},
	};
}

/** The finding an outcome settles, which a post settles at most once. */
export const outcomeKey = (o: FindingOutcome): string =>
	`${o.repository}\0${o.number}\0${o.harness}\0${o.session}\0${o.round}\0${o.finding}`;

/**
 * An ingest server's HTTP 422 refusal of a review post for some of its outcomes alone: those on rounds of repositories
 * its Kixel Quest App does not cover. The sender keeps them for a later post and posts the rest again without them.
 */
export interface OutcomesRefused {
	error: string;
	outcomes: FindingOutcome[];
}

/** {@link OutcomesRefused} from a 422's body, or null for a refusal of the whole post, which names no outcomes. */
export function parseOutcomesRefused(value: unknown): OutcomesRefused | null {
	const { fail, isObject, exact, text } = review;
	if (!isObject(value) || value.outcomes === undefined) return null;
	exact(value, ["error", "outcomes"], "the refusal");
	if (!Array.isArray(value.outcomes) || value.outcomes.length === 0) return fail("the refusal names no outcomes");
	return { error: text(value.error, "the refusal's error"), outcomes: value.outcomes.map(findingOutcome) };
}

/**
 * A review post's body, failing whole on any malformed run or outcome, a round or outcome sent twice, or runs naming
 * more than one repository.
 */
export function parseReviews(value: unknown): ReviewUpload {
	const { fail, isObject, exact, pull } = review;
	if (!isObject(value)) return fail("the post is not an object");
	exact(value, ["repositoryId", "runs", "outcomes"], "the post");
	const repositoryId = pull(value.repositoryId, "the post's repository ID");
	const upload = parseWorkerReviews({ runs: value.runs, outcomes: value.outcomes });
	if (new Set(upload.runs.map((run) => run.repository)).size > 1) fail("the post's runs name more than one repository");
	return { repositoryId, ...upload };
}

/** {@link parseReviews} for the legacy Worker's body, which names no repository ID. */
export function parseWorkerReviews(value: unknown): WorkerReviewUpload {
	const { fail, isObject, exact } = review;
	if (!isObject(value)) return fail("the post is not an object");
	exact(value, ["runs", "outcomes"], "the post");
	if (!Array.isArray(value.runs)) return fail("the post has no run list");
	if (!Array.isArray(value.outcomes)) return fail("the post has no outcome list");
	const runs = value.runs.map(reviewRun);
	const outcomes = value.outcomes.map(findingOutcome);
	const rounds = runs.flatMap((run) =>
		run.rounds.map((r) => `${run.repository}\0${run.number}\0${r.harness}\0${r.session}\0${r.round}`),
	);
	if (new Set(rounds).size !== rounds.length) fail("the post holds a round twice");
	const settled = outcomes.map(outcomeKey);
	if (new Set(settled).size !== settled.length) fail("the post settles a finding twice");
	// A passed run keeps a gating finding only where binding arbitration refuted it, so the raw findings stay for calibration.
	const refuted = new Set(settled.filter((_, i) => outcomes[i]!.outcome === "refuted"));
	for (const run of runs) {
		if (run.outcome !== "passed") continue;
		for (const r of run.rounds) {
			if (r.seat === "shadow") continue;
			const open = r.findings.findIndex(
				(_, i) => !refuted.has(`${run.repository}\0${run.number}\0${r.harness}\0${r.session}\0${r.round}\0${i + 1}`),
			);
			if (open >= 0) fail("a run with findings did not pass");
		}
	}
	return { runs, outcomes };
}
