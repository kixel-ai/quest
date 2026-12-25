import { SEATS, SETTLED, SEVERITIES, TIERS } from "@kixel-ai/quest-protocol/constants";
import { checkpoint, reviewDecision } from "@kixel-ai/quest-protocol/review";
import { type At, type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

export {
	SEATS,
	SETTLED,
	SEVERITIES,
	type SeatRole,
	type Settled,
	type Severity,
	TIERS,
	type Tier,
} from "@kixel-ai/quest-protocol/constants";
export {
	type PostedCheckpoint,
	parseCheckpoint,
	parseReviewDecision,
	type ReviewDecision,
} from "@kixel-ai/quest-protocol/review";

// A review post, `POST /reviews` on Kixel Quest: what one `quest review` run settled on a PR's head, and the outcomes
// of its findings as later rounds settle them. Kixel Quest imports this shape and parser, so sender and store agree.

/**
 * How a run left its head, as its `quest review` status attests it: every gating reviewer passed it, none ran since it
 * is low risk, the maintainer accepted the open findings, or findings are still open, which reviews nothing.
 */
export const RUN_OUTCOMES = ["passed", "passed with no local reviewer", "findings accepted", "findings open"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/**
 * The `Ask first` gates only a reader can judge, as the question each asks. A `quest review` status attests which of
 * them its head trips, so a landing no person or coordinator picks never bypasses one.
 */
export const ASK_FIRST = {
	plan_override: "Does it override a settled plan or Goal that no recorded decision covers?",
	pivot: "Does it make a major architecture, public API, or wire format pivot?",
	trust_boundary: "Does it widen a trust boundary, such as CODEOWNERS, a merge gate, or a workflow's permissions?",
	irreversible: "Does landing it cut a release or destroy production data or schema?",
} as const;
export type AskFirst = keyof typeof ASK_FIRST;
/** {@link ASK_FIRST}'s gates, in the order a status names them. */
export const ASK_FIRST_GATES = Object.keys(ASK_FIRST) as AskFirst[];

const findingFields = s.object({
	path: s.text,
	...s.lines,
	severity: s.enum(SEVERITIES),
	title: s.text,
	/** The finding's full text; absent on a round posted before bodies were, never `""`. */
	body: s.optional(s.text),
});

/** One finding a round raised, its lines null where none fits. */
export type PostedFinding = Infer<typeof findingFields>;

const finding = s.refine(findingFields, s.range);

// A round's id joins its harness, session, and number with colons, so a harness holding one would make two ids alike.
const harness = s.refine(s.text, (name, at) => {
	if (name.includes(":")) at.fail("holds a colon");
});

const postedModel = s.object({ harness, model: s.text, effort: s.text });

/** A model that took part in a dispute, as its harness names it. */
export type PostedModel = Infer<typeof postedModel>;

const roundFields = s.object({
	...postedModel.shape,
	seat: s.enum(SEATS),
	/** The reviewing session, its harness's own ID. */
	session: s.text,
	/** Its place in the session, from 1. */
	round: s.ordinal,
	/** How ready the head is to land, 0 to 10; null only on a round from before scores, as a backfill sends. */
	score: s.nullable(s.score),
	/** The score's one-sentence reason, null exactly when the score is. */
	rationale: s.nullable(s.text),
	findings: s.array(finding),
	/** The low-severity notes the round left beside its findings, which gate nothing; absent on a round posted before notes were. */
	notes: s.optional(
		s.array(
			s.refine(finding, ({ severity }, at) => {
				if (severity !== "low") at.fail("is not low severity");
			}),
		),
	),
});

/** One reviewing seat's round on the run's head. */
export type PostedRound = Infer<typeof roundFields>;

const round = s.refine(roundFields, ({ score, rationale }, at) => {
	if ((score === null) !== (rationale === null)) at.fail("holds a score or a rationale alone");
});

/** How the tiebreaker rules on a disputed finding. */
export const RULINGS = ["uphold", "dismiss"] as const;
export type RulingVerdict = (typeof RULINGS)[number];

const ruling = s.object({
	...postedModel.shape,
	/** The tiebreaker's session. */
	session: s.text,
	verdict: s.enum(RULINGS),
	/** Whether the finding, if real, is a loss nothing undoes, which only the maintainer may dismiss. */
	irreversible: s.boolean,
	/** Whether the ruling closed the finding as refuted. A dismissal can be advisory. */
	closed: s.optional(s.boolean),
	reason: s.text,
});

/** The tiebreaker's ruling on a peer-refuted finding, and the model that ruled. */
export type PostedRuling = Infer<typeof ruling>;

const disputeFields = s.object({
	/** The disputed finding's round as `harness:session:round`, as {@link FindingOutcome} names it. */
	roundId: s.roundId,
	/** The finding's place in that round, from 1. */
	finding: s.ordinal,
	path: s.text,
	...s.lines,
	title: s.text,
	body: s.text,
	/** The writer's refutation and the reviewer's reply to it; null where the writer refuted nothing. */
	writer: s.nullable(s.object({ refutation: s.text, reviewerReply: s.text })),
	/** The peer seat's refutation and the model that made it, its session null where none was reported. */
	peer: s.nullable(s.object({ ...postedModel.shape, session: s.nullable(s.text), refutation: s.text })),
	/** The tiebreaker's ruling on the peer's refutation; null where none ruled. */
	ruling: s.nullable(ruling),
});

/**
 * A finding someone refuted: the writer, with its reviewer's reply, or the peer seat, which a
 * tiebreaker may then rule on. At least one refutation is present.
 */
export type PostedDispute = Infer<typeof disputeFields>;

const dispute = s.refine(disputeFields, (disputed, at) => {
	s.range(disputed, at);
	if (disputed.writer === null && disputed.peer === null) at.fail("names no refutation");
	// The tiebreaker rules only on what a peer refuted.
	if (disputed.ruling !== null && disputed.peer === null) at.fail("has no peer refutation", "ruling");
});

const risk = s.object({
	tier: s.enum(TIERS),
	reason: s.text,
	/** The classifier's own tier, lower when a reviewer raised it. */
	classified: s.enum(TIERS),
	/** The class a `quest` before the `## Low` list still sends, which counts for nothing now. */
	class: s.ignored(),
	classifier: s.nullable(s.object({ harness: s.text, model: s.text, effort: s.text, session: s.text })),
	/**
	 * The base's risk file the classifier read: 12 hex characters of its blob, or `none`.
	 * Null where a run does not say, which Kixel Quest counts as it always has; the post may leave the field out.
	 */
	riskFile: s.default(
		s.nullable(s.string({ pattern: /^(?:[0-9a-f]{12}|none)$/, expected: "12 hex characters or none" })),
		null,
	),
});

/**
 * The head's risk tier before and after review, and the model that classified it, null when a path or default set it,
 * as an older `quest` posted it.
 */
export type PostedRisk = Infer<typeof risk>;

/** Who accepted a `findings accepted` run: the maintainer via `--accept` or the in-review advisor. */
export const ACCEPTED_BY = ["maintainer", "advisor"] as const;
export type AcceptedBy = (typeof ACCEPTED_BY)[number];

/** What every `quest review` run on a PR's head holds, whether its seats reviewed the head or it carries an earlier pass. */
const runFields = s.object({
	authorAccess: s.optional(s.enum(["write", "read"])),
	changedCodeowners: s.optional(s.boolean),
	changedGithub: s.optional(s.boolean),
	changedRules: s.optional(s.boolean),
	decisions: s.optional(s.array(reviewDecision)),
	/** Status IDs whose decision list this run explicitly carries forward. */
	coveredStatuses: s.optional(s.array(s.text, { unique: (status) => status })),
	repository: s.repository,
	number: s.ordinal,
	head: s.sha,
	/** The base branch, and the merge base the run diffed the head from. */
	base: s.object({ ref: s.text, sha: s.sha }),
	/** Present only on a run an older `quest` posted, since `quest` classifies no risk tier. */
	risk: s.optional(risk),
	outcome: s.enum(RUN_OUTCOMES),
	/** Present only on `findings accepted` runs; omitted by older CLIs, which read as `"maintainer"`. */
	acceptedBy: s.optional(s.enum(ACCEPTED_BY)),
	// The calibration fields below are absent on a run posted before they were, which Kixel Quest's replay of its raw
	// log reads; one present is strict, `null` included. Unlike `riskFile`, an absent one is never read as `null`.
	/** The rules the run reviewed under, as its sender names them. */
	rulesVersion: s.optional(s.text),
	/**
	 * The id GitHub gave the `quest review` status the run set on its head before posting, which orders one person's
	 * rounds in a seat across hosts; absent where the run set none, so nothing infers what it replaced.
	 */
	order: s.optional(s.ordinal),
	/**
	 * GitHub node ID of the review status. An acceptance checkpoint requires this ID.
	 * If the head moved, the reviewed run and its carry share the status set on the moved head.
	 * The carry identifies that head and its base. Only the reviewed run holds the checkpoint.
	 */
	status: s.optional(s.text),
});

const turnId = (r: PostedRound) => `${r.harness}:${r.session}:${r.round}`;

const reviewedFields = s.object({
	...runFields.shape,
	rounds: s.array(round, { unique: turnId }),
	/** The level the run reviewed at. */
	level: s.optional(s.size),
	disputes: s.optional(s.array(dispute)),
	checkpoint: s.optional(checkpoint),
	/** The level's second reviewer, when the run never started it since its last clean round covers the change's files. */
	unneeded: s.optional(postedModel),
});

/** A run whose seats reviewed its head: each seat's round (empty only on an older quest's low-tier runs). */
export type ReviewedRun = Infer<typeof reviewedFields>;

const carry = s.object({ from: s.sha, reason: s.text });

/** The reviewed head a carried run's pass comes from, and why the writer found the edits since too trivial to review. */
export type PostedCarry = Infer<typeof carry>;

const carriedFields = s.object({
	...runFields.shape,
	outcome: s.enum(["passed", "passed with no local reviewer", "findings accepted"]),
	rounds: s.transform(s.array(s.unknown, { max: 0 }), (): [] => []),
	carried: carry,
});

/**
 * A carried run, which ran no reviewer: its head carries the pass of an earlier reviewed head, so it holds
 * no rounds, and its outcome and risk are that review's.
 */
export type CarriedRun = Infer<typeof carriedFields>;

/** One `quest review` run on a PR's head; `"carried" in run` tells a carried run from a reviewed one. */
export type ReviewRun = ReviewedRun | CarriedRun;

function checkRun(run: ReviewRun, at: At): void {
	if (run.coveredStatuses && !run.decisions) at.fail("is set without decisions", "coveredStatuses");
	if (run.acceptedBy !== undefined && run.outcome !== "findings accepted")
		at.fail("is set on a run that accepted nothing", "acceptedBy");
	if (run.outcome === "passed with no local reviewer" && run.risk?.tier !== "low")
		at.fail("passed with no local reviewer though its risk is not low");
}

const reviewed = s.refine(reviewedFields, (run, at) => {
	checkRun(run, at);
	const { checkpoint: after, outcome, rounds } = run;
	if (after) {
		if (outcome === "findings accepted" && !run.status) at.fail("needs its acceptance's status", "checkpoint");
		if (outcome === "passed with no local reviewer") at.fail("is set on a run without reviewers", "checkpoint");
		// A retry can reuse a seat. An acceptance, however, must await its own status.
		if (outcome === "findings accepted" && rounds.some((each) => after.answered?.includes(turnId(each))))
			at.fail("answers its own acceptance's turns", "checkpoint");
	}
	if (run.unneeded && rounds.some((each) => each.seat === "second"))
		at.fail("is set though the second seat ran", "unneeded");
	if ((outcome === "passed with no local reviewer") !== rounds.every((each) => each.seat === "shadow"))
		at.fail("must pass with no local reviewer exactly when no gating seat ran");
});

const carried = s.refine(carriedFields, (run, at) => {
	checkRun(run, at);
	if (run.carried.from === run.head) at.fail("is the run's own head", "carried", "from");
});

const refFields = {
	harness,
	session: s.text,
	round: s.ordinal,
	finding: s.ordinal,
};
const findingRef = s.object(refFields);

/** A posted finding on a PR, by its round's harness, session and number and its place in the round, from 1. */
export type FindingRef = Infer<typeof findingRef>;

/** The schema of a posted finding, by its PR and its {@link FindingRef}. */
export const postedCopy = s.object({ repository: s.repository, number: s.ordinal, ...refFields });

const outcomeFields = s.object({
	...postedCopy.shape,
	outcome: s.enum(SETTLED),
	reason: s.text,
	/**
	 * The finding on the same PR that a later round carried this superseded one into, so a ruling on this one follows
	 * it; absent on any other outcome, and on a supersession that dropped the finding.
	 */
	carriedTo: s.optional(findingRef),
});

/** A posted finding's outcome, naming it by its round's session and number and its place in the round, from 1. */
export type FindingOutcome = Infer<typeof outcomeFields>;

/** The finding an outcome settles, which a post settles at most once. */
export const outcomeKey = (o: Infer<typeof postedCopy>): string =>
	`${o.repository}\0${o.number}\0${o.harness}\0${o.session}\0${o.round}\0${o.finding}`;

const outcome = s.refine(outcomeFields, (settled, at) => {
	if (settled.carriedTo && settled.outcome !== "superseded")
		at.fail("is set on an outcome other than superseded", "carriedTo");
});

/** The schema of the outcomes a post settles, each finding once. */
export const findingOutcomes = s.array(outcome, { unique: outcomeKey });

const refusal = s.object({ error: s.text, outcomes: s.array(outcome, { min: 1 }) });

/**
 * An ingest server's HTTP 422 refusal of a review post for some of its outcomes alone: those on rounds of repositories
 * its Kixel Quest App does not cover. The sender keeps them for a later post and posts the rest again without them.
 */
export type OutcomesRefused = Infer<typeof refusal>;

/** {@link OutcomesRefused} from a 422's body, or null for a refusal of the whole post, which names no outcomes. */
export const parseOutcomesRefused = (value: unknown): OutcomesRefused | null =>
	parse(
		s.having(
			"outcomes",
			refusal,
			s.transform(s.unknown, () => null),
		),
		value,
		"review refusal",
	);

const workerFields = s.object({ runs: s.array(s.having("carried", carried, reviewed)), outcomes: findingOutcomes });

/** A review post as the legacy Worker takes it, which predates repository IDs. */
export type WorkerReviewUpload = Infer<typeof workerFields>;

const uploadFields = s.object({ repositoryId: s.ordinal, ...workerFields.shape });

/**
 * What `quest review` posts at once: its runs, all on PRs of the one repository whose GitHub ID it carries, as the
 * sender resolved its name, and the outcomes it settled.
 */
export type ReviewUpload = Infer<typeof uploadFields>;

function checkUpload({ runs, outcomes }: WorkerReviewUpload, at: At): void {
	const seen = new Set<string>();
	// A passed run keeps a gating finding only where binding arbitration refuted it, so the raw findings stay for calibration.
	const refuted = new Set(outcomes.filter((each) => each.outcome === "refuted").map(outcomeKey));
	for (const [i, { repository, number, outcome: ended, rounds }] of runs.entries())
		for (const [j, { harness, session, round, seat, findings }] of rounds.entries()) {
			const turn = { repository, number, harness, session, round };
			const key = outcomeKey({ ...turn, finding: 0 });
			if (seen.has(key)) at.fail("appears twice in the post", "runs", i, "rounds", j);
			seen.add(key);
			if (ended !== "passed" || seat === "shadow") continue;
			const open = findings.findIndex((_, index) => !refuted.has(outcomeKey({ ...turn, finding: index + 1 })));
			if (open >= 0) at.fail("is open though its run passed", "runs", i, "rounds", j, "findings", open);
		}
}

const workerUpload = s.refine(workerFields, checkUpload);
const upload = s.refine(uploadFields, (post, at) => {
	checkUpload(post, at);
	if (post.runs.some((run) => run.repository !== post.runs[0]!.repository))
		at.fail("name more than one repository", "runs");
});

/**
 * A review post's body, failing whole on any malformed run or outcome, a round or outcome sent twice, or runs naming
 * more than one repository.
 */
export const parseReviews = (value: unknown): ReviewUpload => parse(upload, value, "review post");

/** {@link parseReviews} for the legacy Worker's body, which names no repository ID. */
export const parseWorkerReviews = (value: unknown): WorkerReviewUpload => parse(workerUpload, value, "review post");
