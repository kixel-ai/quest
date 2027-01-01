// The records a review keeps and reports, shared by every module that runs, saves, or prints one.

import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import type { Routing } from "@kixel-ai/quest-core/record";
import {
	ASK_FIRST_GATES,
	type AskFirst,
	type FindingOutcome,
	type FindingRef,
	SEATS,
} from "@kixel-ai/quest-core/reviews";
import type { WriterComment } from "@kixel-ai/quest-github/review-trust";
import type { PullProgress } from "@kixel-ai/quest-protocol/pr-state";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import type { GitContext } from "../pr/github";
import type { recorded } from "../telemetry/models-record";
import type { Skip } from "./errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import type { Copy } from "./outcomes";
import type { Transport } from "./process";
import type { ReducedState } from "./reducer";

export const SEVERITIES = ["high", "medium", "low"] as const;

/** What became of a finding by the next round: the head fixes it, the author's refutation holds, or it still holds. */
export const DISPOSITIONS = ["fixed", "refuted", "open"] as const;

/**
 * A seat beside the pick, on a multi-seat level (`third` is kept for historical records).
 */
export type ExtraSeat = "second" | "third";
/** Every seat past the first, in order. */
export const EXTRA_SEATS: readonly ExtraSeat[] = ["second", "third"];

export const seatId = s.object({ reviewer: s.enum(REVIEW_HARNESSES), seat: s.optional(s.enum(EXTRA_SEATS)) });

/** A reviewer's seat on a branch: its harness, and its seat beside the pick, if any. */
export type SeatId = Infer<typeof seatId>;

export const finding = s.object({
	/** Repository-relative path. */
	file: s.string(),
	/** The line at the reviewed head, or null when no single line fits. */
	line: s.nullable(s.number()),
	severity: s.enum(SEVERITIES),
	title: s.string(),
	/** The concrete scenario, the input or state and the wrong result, then the recommended fix. */
	body: s.string(),
	/** The number of the last round's finding this one reports again, kept open; absent for a new one. */
	carries: s.optional(s.number()),
	/** The seat that raised it, where another seat's round carries it, which keeps the credit. */
	raised: s.optional(seatId),
});

export type Finding = Infer<typeof finding>;

const { file, line, title, body } = finding.shape;
export const decision = s.object({ file, line, title, body });

/**
 * A consequential choice the change makes that no one asked for, which a reviewer flags for the maintainer's pick: no
 * defect, so it takes no number or answer and never holds the head, but it holds automatic merge selection.
 */
export type Decision = Infer<typeof decision>;

export const flagged = s.object({
	...decision.shape,
	seats: s.array(s.enum(SEATS)),
});

/** A decision the branch's reviewers flagged, with each seat that flagged it, the pick's as `pick`. */
export type Flagged = Infer<typeof flagged>;

const settled = s.object({
	...finding.shape,
	/** Its number in the last round, counted across every reviewer's findings in order. */
	number: s.number(),
	disposition: s.enum(DISPOSITIONS),
	/** One sentence citing the fix or the refutation's evidence, or why it still holds. */
	reason: s.string(),
});

/** A finding of the last round, with what became of it by this one. */
export type Settled = Infer<typeof settled>;

/**
 * A finding an earlier round on the branch settled without a fix: one the author refuted, or the maintainer
 * accepted. Every later reviewer is told of it, whichever reviewer raised it, so none reports it again as new.
 */
export interface Past extends Finding {
	disposition: "refuted" | "accepted";
	/** The reviewer's reason the refutation holds, or the maintainer's for accepting it. */
	reason: string;
}

const usage = s.object({
	turn: s.enum(["review", "findings"]),
	input: s.number(),
	cached: s.number(),
	output: s.number(),
});

/** Tokens one reviewer turn reported; `cached` is the part of `input` read from the prompt cache. */
export type Usage = Infer<typeof usage>;

export const round = s.object({
	reviewer: s.enum(REVIEW_HARNESSES),
	/** The seat the round is in, absent for the pick's. */
	seat: s.optional(s.enum(EXTRA_SEATS)),
	model: s.string(),
	effort: s.string(),
	/** The branch whose session the round continues. */
	branch: s.string(),
	/** The PR size that picked the reviewer. */
	size: s.enum(SIZES),
	/** Where the size came from: the quest's path on the base, `--size`, or `default`. */
	sizeFrom: s.string(),
	session: s.string(),
	/** 1 for the session's first round. */
	round: s.number(),
	base: s.object({ ref: s.string(), sha: s.string() }),
	head: s.string(),
	usage: s.array(usage),
	/** How ready the head is to land, from 0 to 10; see `SCALE`. */
	score: s.number(),
	/** One sentence on why. */
	rationale: s.string(),
	/** The approach the reviewer would build instead, and why, or null when it found none better. */
	recommendation: s.nullable(s.string()),
	/** The findings that hold the head: each a realistic way the change hurts someone, or the wrong direction. */
	findings: s.array(finding),
	/** What the reviewer rated low: the author's to take or leave, never held, answered, or carried to a later round. */
	notes: s.array(finding),
	/** The decisions the round flagged; absent when none. */
	decisions: s.optional(s.array(decision)),
	/** The `Ask first` gates the reviewer found the whole change trips; absent when it judged none. */
	askFirst: s.optional(s.array(s.enum(ASK_FIRST_GATES))),
	/** The security pass the reviewer reported on a contributor's PR; absent on a writer's. */
	securityPass: s.optional(s.enum(["clear", "failed"])),
	/**
	 * The last round's findings, settled by this round, and its head, absent when another host ran it; null on the PR's
	 * first round.
	 */
	earlier: s.nullable(s.object({ head: s.optional(s.string()), findings: s.array(settled) })),
	/** No reviewer ran, since its last round of this very change left nothing open. */
	unchanged: s.boolean,
});

/** One reviewer's finished round, as `quest review` prints it. */
export type Round = Infer<typeof round>;

/** Whether a round gave no verdict: earlier CLIs could save a zero that holds nothing, which its notes do not explain. */
export const unread = (round: Round) => round.score === 0 && round.findings.length === 0;

/** A reply's verdict on the reviewed head; `earlier` settles the last round's findings by their number. */
export type Verdict = Pick<
	Round,
	"score" | "rationale" | "recommendation" | "findings" | "securityPass" | "askFirst"
> & {
	earlier: { finding: number; disposition: Settled["disposition"]; reason: string }[];
	decisions: Decision[];
};

/**
 * The base: `<remote>/<branch>`, by default origin's default branch, which the
 * round fetches, or one whose remote-tracking ref `fetchBase` already made
 * current, which the round reads without the network.
 */
type BaseOptions = { base?: string; fetched?: false } | { base: string; fetched: true };

export type ReviewOptions = BaseOptions & {
	/** The open PR the command named, independent of the checkout's branch. */
	selected?: {
		ref: string;
		head: string;
		branch: string;
		/** Its base repository, as lowercase `owner/repo`. */
		repository: string;
		number: number;
		/** Throw once the PR no longer has this head and base, or `body` when given. */
		verify?(body: string | undefined): Promise<void>;
	};
	/** The checkout to review, already resolved when the CLI ran preflight. */
	root: string | GitContext;
	/** The reviewer; defaults to the first of its list that can run. */
	harness?: ReviewHarness;
	model?: string;
	effort?: string;
	/** The PR's explicit size, subject to the review floor. */
	size?: Size;
	/** The author's fixes and refutations of the last round's findings. */
	responses?: string;
	/** Start a new session instead of resuming the branch's last one. */
	fresh?: boolean;
	/** The coverage check requested a round, which must be able to supply a missing writer attestation. */
	ifNeeded?: boolean;
	/**
	 * The branch whose session the round continues, instead of the checked-out
	 * one or its upstream; required on a detached `HEAD`.
	 */
	branch?: string;
	/** Stops the run, its fetches and reviewer CLIs included; the session keeps its earlier rounds. */
	signal?: AbortSignal;
	/**
	 * The round is a PR's own build judging itself, which records nothing, so its sessions and findings
	 * are kept apart from those a recorded round resumes.
	 */
	own?: boolean;
	/** The reason for accepting the findings the last rounds of the head left open, running no reviewer. */
	accept?: string;
	/** Who accepted the open findings (`maintainer` by default, or `orchestrator` under `[repo] decisions = "orchestrator"`). */
	acceptedBy?: "maintainer" | "orchestrator";
};

export interface ReviewDependencies {
	env: NodeJS.ProcessEnv;
	/** Runs the reviewers' CLIs, as child processes by default. */
	transport?: Transport;
	/**
	 * The `## Models` record of the open PR from `branch` into `base`, or null when it has none; without
	 * it, only the options pick the reviewer.
	 */
	models?: (context: GitContext, base: string, branch: string) => Promise<PullModels | null>;
	/**
	 * What any host recorded of reviews of the open PR, or null when it cannot be read: the level no run goes below, and
	 * the findings another host's run left open.
	 */
	progress?: (pull: IdentifiedPull) => Promise<PullProgress | null>;
	/** Number of failing review statuses since the latest writer comment or passing review status. */
	stallSince?: (pull: IdentifiedPull) => Promise<number | null>;
	/**
	 * Fails unless the run can be recorded, before any reviewer spends a round, and returns the open PR it records on,
	 * or null when there is none; without it, nothing is checked.
	 */
	posting?: (context: GitContext, base: string, branch: string, baseSha: string) => Promise<IdentifiedPull | null>;
	/** The open PR a run that does not post reviews, or null when there is none, so its level floor holds per PR. */
	identify?: (context: GitContext, base: string, branch: string) => Promise<IdentifiedPull | null>;
	/**
	 * Whether `pull` merged, asked only of a saved review's PR that is not the run's own, so a branch name a merged PR
	 * left reviews its next PR afresh. It throws where the forge cannot say; without it, as in a build that reads no
	 * forge, no PR counts as merged.
	 */
	merged?: (pull: PostedOn) => Promise<boolean>;
	/** Which of `pulls` closed, merged or not. It throws where the forge cannot say. */
	closed?: (pulls: PostedOn[]) => Promise<PostedOn[]>;
	/**
	 * One snapshot of the PR body and the author's write access, or null without an open PR, with the PR's comments,
	 * review bodies, and inline review comments by accounts with write access, verified before any reviewer runs, since
	 * a reviewer's sandbox cannot.
	 */
	author?: (
		context: GitContext,
		base: string,
		branch: string,
	) => Promise<(Contributor & { writer: boolean; comments?: WriterComment[] }) | null>;
	/**
	 * Queues a session for a records flush, as the stop hook does an interactive one, since no hook runs in a
	 * reviewer. It says for itself anything the person must hear, and must not throw, so a round never fails on it.
	 */
	queue(session: Started): void;
	/** Tells the person why the run waits, as while another review of the same branch runs. */
	warn?(text: string): void;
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
	role: "reviewing";
	/** What a reviewer's seat was routed for. */
	routing?: Routing;
}

/** A session a round started, before the run adds the caller’s checkout and the branch reviewed. */
export type Spent = Omit<Started, "branch" | "cwd">;

const bySeverity = s.object({ high: s.number(), medium: s.number(), low: s.number() });

export const tally = s.object({
	reviewer: s.enum(REVIEW_HARNESSES),
	/** The seat's tally, kept apart from the pick's; absent for the pick's. */
	seat: s.optional(s.enum(EXTRA_SEATS)),
	/**
	 * Its latest round's model, effort, and session, which the record names even once a run leaves it out; absent when
	 * only other hosts ran its rounds.
	 */
	model: s.optional(s.string()),
	effort: s.optional(s.string()),
	session: s.optional(s.string()),
	rounds: s.number(),
	/** Each finding it raised, once however many rounds of either seat keep it open, by its latest severity. */
	findings: bySeverity,
	/** Its first round's findings by severity, which later rounds leave as they were; absent on a tally begun before. */
	first: s.optional(bySeverity),
	fixed: s.number(),
	refuted: s.number(),
});

/** One reviewer's findings across every round on a branch, which a `--new` session continues. */
export type Tally = Infer<typeof tally>;

/** Findings still open across a reviewer's rounds. */
export const openCount = ({ findings, fixed, refuted }: Tally): number =>
	SEVERITIES.reduce((sum, severity) => sum + findings[severity], 0) - fixed - refuted;

export const unneeded = s.object({ harness: s.string(), model: s.string(), effort: s.string(), seat: s.enum(SEATS) });

/** The reviewer of a level's second seat that a run did not need; see `sparable`. */
export type Unneeded = Infer<typeof unneeded>;

/** What a run of `quest review` gives: each reviewer's round, every tally on the branch, and the state to save. */
export type ReviewResult = Readonly<ReviewFields>;

/** What {@link ReviewResult} makes read-only. */
export interface ReviewFields {
	/** The level requires a seat absent from this run. */
	partial?: true;
	/** The seat that did not run since its own last round still covers the change's files. */
	unneeded?: Unneeded;
	/** Each reviewer's round. */
	rounds: Round[];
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
	/** Why the review stalled, so the maintainer picks what comes next; absent while its rounds converge. */
	stallReason?: string;
	/** The open PR the run was sized and seated for, if any, so its record goes on no other. */
	pull?: PostedOn;
	/** The reason for accepting the open findings of `rounds`, from `quest review accept`. */
	accepted?: string;
	/** Who accepted the open findings (`maintainer` or `orchestrator`); set whenever `accepted` is. */
	acceptedBy?: "maintainer" | "orchestrator";
	/** Whether the base's `quest.toml` sets `[repo] decisions = "orchestrator"`. */
	orchestratorDecisions?: boolean;
	/** Whether two reviewers read the change at every size, whose findings no orchestrator accepts. */
	guarded?: boolean;
	/** The seat whose session keys the run in Kixel Quest, absent for the pick's. */
	runSeat?: ExtraSeat;
	/** Every decision the branch's rounds flagged, which no one has settled; absent when none. */
	decisions?: Flagged[];
	/**
	 * The `Ask first` gates any of the branch's rounds found it trips; absent when a reviewer of this head judged none, so
	 * nothing attests them.
	 */
	askFirst?: AskFirst[];
	/** The contributor's PR body the run read; absent for a writer's PR. */
	body?: string;
	/** The original diff of a pass or acceptance applied to a new head. */
	moved?: { head: string; mergeBase: string };
	/**
	 * The outcomes the run posts wherever it is recorded: those of earlier posted rounds it settled, each for the PR its
	 * round was posted on, settled or carried forward by a round, and those a failed post left for a later one.
	 */
	outcomes: FindingOutcome[];
	/** Each finding an acceptance defers, with the posted copy it stands for, if any. */
	deferred?: { finding: FindingRef; copy: Copy | null }[];
	/** The branch's saved state once this run is kept, holding what its post carries until one goes out. */
	state: ReducedState;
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

/** Whether two places are the same PR. */
export const samePull = (a: PostedOn, b: PostedOn) => a.repository === b.repository && a.number === b.number;

/** A branch's open PR, with its base repository's GitHub ID, which Kixel Quest keys its records by across renames. */
export type IdentifiedPull = PostedOn & { repositoryId: number };

/** One of the base's agent instruction files, by its repository-relative path. */
export interface Instructions {
	path: string;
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
