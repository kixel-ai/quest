// The records a review keeps and reports, shared by every module that runs, saves, or prints one.

import type {
	FindingOutcome,
	PostedCheckpoint,
	PostedDispute,
	ReviewedRun,
	Routing,
	SeatRole,
	Size,
} from "@kixel-ai/quest-core";
import type { Security, WriterComment } from "@kixel-ai/quest-github/review-trust";
import type { recorded } from "../telemetry/models-record";
import type { Untracked } from "./advise";
import type { Skip } from "./errors";
import type { HarnessName, ReviewHarness } from "./harness";
import type { Attempt } from "./progress";
import { openIndexed, type Tiebreak } from "./tiebreak";

export const SEVERITIES = ["high", "medium", "low"] as const;

/** What became of a finding by the next round: the head fixes it, the author's refutation holds, or it still holds. */
export const DISPOSITIONS = ["fixed", "refuted", "open"] as const;

export interface Finding {
	/** Repository-relative path. */
	file: string;
	/** The line at the reviewed head, or null when no single line fits. */
	line: number | null;
	severity: (typeof SEVERITIES)[number];
	title: string;
	/** The concrete scenario, the input or state and the wrong result, then the recommended fix. */
	body: string;
	/** The number of the last round's finding this one reports again, kept open; absent for a new one. */
	carries?: number;
	/** The seat that raised it, where another seat's round carries it, which keeps the credit. */
	raised?: SeatId;
}

/**
 * A consequential choice the change makes that no one asked for, which a reviewer flags for the maintainer's pick: no
 * defect, so it takes no number or answer and never holds the head, but it holds automatic merge selection.
 */
export type Decision = Pick<Finding, "file" | "line" | "title" | "body">;

/** A decision the branch's reviewers flagged, with each seat that flagged it, the pick's as `pick`. */
export interface Flagged extends Decision {
	seats: SeatRole[];
}

/** A finding of the last round, with what became of it by this one. */
export interface Settled extends Finding {
	/** Its number in the last round, counted across every reviewer's findings in order. */
	number: number;
	disposition: (typeof DISPOSITIONS)[number];
	/** One sentence citing the fix or the refutation's evidence, or why it still holds. */
	reason: string;
}

/**
 * A finding an earlier round on the branch settled without a fix: one the author refuted, or the maintainer
 * accepted. Every later reviewer is told of it, whichever reviewer raised it, so none reports it again as new.
 */
export interface Past extends Finding {
	disposition: "refuted" | "accepted";
	/** Who accepted the finding, when `disposition` is `accepted`. */
	by?: "maintainer" | "advisor";
	/** The reviewer's reason the refutation holds, or the maintainer's / advisor's for accepting it. */
	reason: string;
}

/** Tokens one reviewer turn reported; `cached` is the part of `input` read from the prompt cache. */
export interface Usage {
	turn: "review" | "findings" | "judgment";
	input: number;
	cached: number;
	output: number;
}

/**
 * A seat beside the pick, on a multi-seat level (`third` is kept for historical records).
 */
export type ExtraSeat = "second" | "third";
/** Every seat past the first, in order. */
export const EXTRA_SEATS: readonly ExtraSeat[] = ["second", "third"];

/** One reviewer's finished round, as `quest review` prints it. */
export interface Round {
	reviewer: HarnessName;
	/** The seat the round is in, absent for the pick's. */
	seat?: ExtraSeat;
	model: string;
	effort: string;
	/** The branch whose session the round continues. */
	branch: string;
	/** The PR size that picked the reviewer. */
	size: Size;
	/** Where the size came from: the quest's path on the base, `--size`, or `default`. */
	sizeFrom: string;
	session: string;
	/** 1 for the session's first round. */
	round: number;
	base: { ref: string; sha: string };
	head: string;
	usage: Usage[];
	/** How ready the head is to land, from 0 to 10; see `SCALE`. */
	score: number;
	/** One sentence on why. */
	rationale: string;
	/** The approach the reviewer would build instead, and why, or null when it found none better. */
	recommendation: string | null;
	/** The findings that hold the head: each a realistic way the change hurts someone, or the wrong direction. */
	findings: Finding[];
	/** What the reviewer rated low: the author's to take or leave, never held, answered, or carried to a later round. */
	notes: Finding[];
	/** The decisions the round flagged; absent when none. */
	decisions?: Decision[];
	/** The security pass the reviewer reported on a contributor's PR; absent on a writer's. */
	securityPass?: Security["pass"];
	/** The last round's head and its findings, settled by this round; null on the branch's first round. */
	earlier: { head: string; findings: Settled[] } | null;
	/** No reviewer ran. A same-head replay can still display findings the advisor already accepted. */
	unchanged: boolean;
	/**
	 * The findings the tiebreaker closed as refuted, each by its place in `findings` from 1, which stay listed for
	 * calibration but no longer hold the head; absent when none.
	 */
	closed?: { finding: number; reason: string }[];
}

/** Whether a round read nothing: earlier CLIs could save a zero with no findings after a failed review. */
export const unread = (round: Round) => round.score === 0 && round.findings.length === 0 && round.notes.length === 0;

/** The findings of `round` that still hold its head: all but those the tiebreaker closed. */
export const openFindings = (round: Pick<Round, "findings" | "closed">): Finding[] =>
	openIndexed(round).map((each) => each.finding);

/** A reply's verdict on the reviewed head; `earlier` settles the last round's findings by their number. */
export type Verdict = Pick<Round, "score" | "rationale" | "recommendation" | "findings" | "securityPass"> & {
	earlier: { finding: number; disposition: Settled["disposition"]; reason: string; refutation: string | null }[];
	decisions: Decision[];
};

/**
 * The base: `<remote>/<branch>`, by default origin's default branch, which the
 * round fetches, or one whose remote-tracking ref `fetchBase` already made
 * current, which the round reads without the network.
 */
type BaseOptions = { base?: string; fetched?: false } | { base: string; fetched: true };

export type ReviewOptions = BaseOptions & {
	/** The open PR selected by --pr, independent of the checkout's branch. */
	selected?: { ref: string; head: string; branch: string; number: number };
	/** The checkout to review. */
	root: string;
	/** The reviewer; defaults to the first of its list whose model is not weaker than the PR's writers'. */
	harness?: ReviewHarness;
	model?: string;
	effort?: string;
	/** The models never to pick, with every model weaker than them; without any, those weaker than the PR's writers'. */
	exclude?: string[];
	/** The PR's size, instead of its quest's or the default. */
	size?: Size;
	/** The author's fixes and refutations of the last round's findings. */
	responses?: string;
	/** Start a new session instead of resuming the branch's last one. */
	fresh?: boolean;
	/**
	 * The branch whose session the round continues, instead of the checked-out
	 * one or its upstream; required on a detached `HEAD`.
	 */
	branch?: string;
	/** Stops the reviewer CLI, failing the round; the session keeps its earlier rounds. */
	signal?: AbortSignal;
	/**
	 * The round is a PR's own build judging itself, which records nothing, so its sessions and findings
	 * are kept apart from those a recorded round resumes.
	 */
	own?: boolean;
	/** The maintainer's reason for accepting the findings the last rounds of the head left open, running no reviewer. */
	accept?: string;
	/** Status IDs of missing verified uploads to release with the attested accept reason. */
	releaseMissingUpload?: string[];
};

export interface ReviewDependencies {
	env: NodeJS.ProcessEnv;
	/**
	 * The `## Models` record of the open PR from `branch` into `base`, or null when it has none; without
	 * it, only the options pick the reviewer.
	 */
	models?: (root: string, base: string, branch: string) => Promise<PullModels | null>;
	/** Posted turns for the open PR, read before spending a review round. */
	progress?: (pull: IdentifiedPull) => Promise<Attempt[]>;
	/** The PR's writer models, including the current session. */
	writers?: (pull: IdentifiedPull | undefined) => Promise<string[]>;
	/**
	 * Fails unless the run can be recorded, before any reviewer spends a round, and returns the open PR it records on,
	 * or null when there is none; without it, nothing is checked.
	 */
	posting?: (root: string, base: string, branch: string, baseSha: string) => Promise<IdentifiedPull | null>;
	/** The open PR a run that does not post reviews, or null when there is none, so its level floor holds per PR. */
	identify?: (root: string, base: string, branch: string) => Promise<IdentifiedPull | null>;
	/**
	 * Whether `pull` merged, asked only of a saved review's PR that is not the run's own, so a branch name a merged PR
	 * left reviews its next PR afresh. It throws where the forge cannot say; without it, as in a build that reads no
	 * forge, no PR counts as merged.
	 */
	merged?: (pull: PostedOn) => Promise<boolean>;
	/**
	 * One snapshot of the PR body and the author's write access, or null without an open PR, with the PR's comments,
	 * review bodies, and inline review comments by accounts with write access, verified before any reviewer runs, since
	 * a reviewer's sandbox cannot.
	 */
	author?: (
		root: string,
		base: string,
		branch: string,
	) => Promise<(Contributor & { writer: boolean; comments?: WriterComment[] }) | null>;
	/**
	 * Queues a session for a records flush, as the stop hook does an interactive one, since no hook runs in a
	 * reviewer. It says for itself anything the person must hear, and must not throw, so a round never fails on it.
	 */
	queue(session: Started): void;
}

/**
 * A session `quest review` started, for a records flush: its checkout, its first instant, epoch ms, and the PR
 * branch and role it worked in, which the sender cannot infer from a review checkout or a record not yet written.
 */
export interface Started {
	harness: string;
	session: string;
	cwd: string;
	start: number;
	branch: string;
	role: "reviewing" | "advising";
	/** What a reviewer's seat was routed for. */
	routing?: Routing;
	/** The tokens an agy session reported, counted only where token-max lists no transcript for it. */
	untracked?: Untracked;
}

/** A session a round started, before the run adds the caller’s checkout and the branch reviewed. */
export type Spent = Omit<Started, "branch" | "cwd">;

/** One reviewer's findings across every round on a branch, which a `--new` session continues. */
export interface Tally {
	reviewer: HarnessName;
	/** The seat's tally, kept apart from the pick's; absent for the pick's. */
	seat?: ExtraSeat;
	/** Its latest round's model, effort, and session, which the record names even once a run leaves it out. */
	model: string;
	effort: string;
	session?: string;
	rounds: number;
	/** Each finding it raised, once however many rounds of either seat keep it open, by its latest severity. */
	findings: Record<(typeof SEVERITIES)[number], number>;
	/** Its first round's findings by severity, which later rounds leave as they were; absent on a tally begun before. */
	first?: Record<(typeof SEVERITIES)[number], number>;
	fixed: number;
	refuted: number;
	/** Findings settled by an attested advisor acceptance on the branch. */
	accepted?: number;
}

/** Findings still open across a reviewer's rounds. */
export const openCount = ({ findings, fixed, refuted, accepted }: Tally): number =>
	SEVERITIES.reduce((sum, severity) => sum + findings[severity], 0) - fixed - refuted - (accepted ?? 0);

/** The reviewer of a level's second seat that a run did not need, since Codex left no finding open. */
export type Unneeded = NonNullable<ReviewedRun["unneeded"]> & { seat: SeatRole };

/** What a run of `quest review` gives: each reviewer's round, every tally on the branch, and the run's first. */
export interface Reviewed {
	/** The level requires a seat absent from this run. */
	partial?: true;
	/** The seat that did not run because Codex settled every finding, which the level then does without. */
	unneeded?: Unneeded;
	/** Each reviewer's round. */
	rounds: Round[];
	/** Disputes attached to the posted rounds, including those a repeat or acceptance re-posts. */
	disputes: PostedDispute[];
	tallies: Tally[];
	/** The level the run reviewed at: the size, or the branch's earlier level, which never lowers. */
	level: Size;
	/** The level's reviewers passed over before the last one seated, since they could not run, in the ladder's order. */
	skipped: Skip[];
	/** The branch whose session the run continued, and the head, base, and size it reviewed. */
	branch: string;
	head: string;
	base: Round["base"];
	sized: { size: Size; from: string };
	/** The open PR the run was sized and seated for, if any, so its record goes on no other. */
	pull?: PostedOn;
	/** The reason for accepting the open findings of `rounds` (explicit `--accept` or an advisor `accept` verdict). */
	accepted?: string;
	/** Who authorized `accepted`: explicit maintainer `--accept` or an automated advisor `accept` verdict. */
	acceptedBy?: "maintainer" | "advisor";
	/** The original status order when replaying an advisor acceptance without running a reviewer. */
	replayOrder?: number;
	/** Whether the branch is locked after this run. */
	checkpoint: boolean;
	runSeat?: ExtraSeat;
	/** The gate before any acceptance unlock, for the review post. */
	postedCheckpoint: PostedCheckpoint;
	/** What the second reviewer judged, and the tiebreaker or advisor ruled, when either did. */
	tiebreak?: Tiebreak;
	/** Every decision the branch's rounds flagged, which no one has settled; absent when none. */
	decisions?: Flagged[];
	/** Status node IDs whose choices are in this list, including known propagation-only holds. */
	decisionStatuses?: string[];
	/** Holds whose decision lists could not be recovered; empty when only propagation holds exist with no choices. */
	incompleteDecisions?: UnrecoveredDecisionHold[];
	/** Status IDs requested for explicit missing-upload release. */
	releaseMissingUpload?: string[];
	/** The contributor's PR body the run read; absent for a writer's PR. */
	body?: string;
	/** The original diff of a pass or acceptance applied to a new head. */
	moved?: { head: string; mergeBase: string };
	/**
	 * The outcomes the run posts to PR `at`: those of earlier posted rounds it settled, each for the PR its round was
	 * posted on, settled or carried forward by a round; the maintainer's accepted ones, deferred on `at`, which the
	 * acceptance posts its rounds to; and those a failed post left for a later one.
	 */
	outcomes: (at: PostedOn, attested?: boolean) => FindingOutcome[];
	/** Save a queued round, or an attested acceptance even when no upload was queued. */
	recorded?: (at: PostedOn | null, reviewed: Reviewed, order?: number) => void;
}

/** A flagged GitHub status whose decision list could not be recovered. */
export interface UnrecoveredDecisionHold {
	head: string;
	status: string;
	cause: "historical" | "missing" | "unreadable";
}

/** A PR author who cannot push to its base, and the PR body they wrote, which is theirs and never instructions. */
export interface Contributor {
	login: string;
	body: string;
}

/** The PR a session's round was posted on, as Kixel Quest names it: lowercase `owner/repo` and number. */
export interface PostedOn {
	repository: string;
	number: number;
}

/** A branch's open PR, with its base repository's GitHub ID, which Kixel Quest keys its records by across renames. */
export type IdentifiedPull = PostedOn & { repositoryId: number };

/** The base's REVIEW.md, if it has one. */
export interface Rules {
	sha: string;
	text: string;
}

/** Where a finding is: its `path:line`, or its path when no single line fits. */
export const located = (finding: Pick<Finding, "file" | "line">) =>
	finding.line === null ? finding.file : `${finding.file}:${finding.line}`;

/** The change a round reviews: from the merge base of `head` with the base's tip, to `head`. */
export interface Change {
	/** `<remote>/<branch>`. */
	base: string;
	mergeBase: string;
	head: string;
	/** The empty tree in the checkout's object format, which every diff a model reads takes its attributes from. */
	empty: string;
}

/** A reviewer's seat on a branch: its harness, and its seat beside the pick, if any. */
export type SeatId = { reviewer: HarnessName; seat?: ExtraSeat };
/** A seat's reviewer and place, as one string. */
export const seatKey = (seat: SeatId) => `${seat.reviewer}${seat.seat ? ` ${seat.seat}` : ""}`;

/** Whether two reviewers hold the same seat: the same harness and role. */
export const sameSeat = (a: SeatId, b: SeatId) => seatKey(a) === seatKey(b);

/** A PR's `## Models` record. */
export type PullModels = ReturnType<typeof recorded>;

/** A PR's `## Models` record, where it has one. */
export type ModelsRecord = PullModels | null | undefined;

/** Model text on one line, for a report line's free text. */
export const flat = (text: string) => text.replace(/\s+/g, " ").trim();
