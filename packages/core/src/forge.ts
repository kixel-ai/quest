// The types quest reads from GitHub and writes to it: pull request, check, review, hold, and queue state, claims,
// activity to wait on, and a PR's discussion; and what opening, holding, and picking a PR take and return.

import type { IdleReason } from "./idle";

/** A GitHub repository, by owner and name. */
export interface Repository {
	owner: string;
	repo: string;
}

/** A pull request by its repository and number. */
export interface PullRequest extends Repository {
	number: number;
}

/** A bad argument, such as a malformed PR or wait point, reported as a usage error. */
export class InputError extends Error {}

/** GitHub or a claim refused the request, such as someone else holding the PR; distinct from a failure. */
export class Refusal extends Error {}

/** A check run or commit status on the head, as `quest status` prints it. */
export interface Check {
	name: string;
	required: boolean;
	/** The lowercased check-run conclusion or status, or commit-status state. */
	result: string;
	url: string | null;
}

/** A reviewer's latest submitted review. */
export interface Review {
	reviewer: string;
	/** approved, changes_requested, commented, or dismissed. */
	state: string;
	/** Whether the review was submitted against the current head. */
	current: boolean;
	commit: string | null;
	submittedAt: string;
	url: string;
}

/** A reaction on the PR or one of its reviews. */
export interface Reaction {
	content: string;
	actor: string;
	createdAt: string;
	/** The PR or review reacted to. */
	url: string;
}

/** An unresolved review thread. */
export interface Thread {
	id: string;
	path: string;
	/** The line on the current diff, or the original line once outdated. */
	line: number | null;
	outdated: boolean;
	lastAuthor: string;
	/** The thread's latest comment. */
	url: string;
}

/**
 * The commit holding the review that counts, which a passing `quest review` status of a user who can push attests.
 * `current` is the PR's head; `diff-identical` an earlier commit whose diff from the base (`git diff <base>...<sha>`)
 * matches the head's, or that the head only merged the base since, each merge the clean merge of its parents; `stale`
 * one whose diff differs otherwise; `unknown` one that cannot be compared, such as a
 * diff too large to render.
 */
export interface ReviewRecord {
	state: "current" | "diff-identical" | "stale" | "unknown";
	head: string;
}

/** One signal on a PR's head that holds it from landing until it is fixed or answered. */
export interface Signal {
	/** `finding`: on the head, from an online reviewer the base requires. `decision`: a marked comment newer than the head's commit. */
	kind: "finding" | "decision";
	/** The review, thread, or comment that raised it. */
	url: string;
	author: string;
	/** The finding's title or thread's first line, or the decision's first line. */
	text: string;
}

/** A hold label on a PR, and the event that took it when the timeline still shows it. */
export interface HoldFact {
	label: string;
	/** Null when the acquisition is older than the available timeline. */
	token: string | null;
	takenAt: string | null;
	age: string | null;
	/** GitHub's verified event URL; the opaque token is not a browser anchor. */
	eventUrl: string | null;
}

/** A draft its starter still holds: one not handed back with `## Waiting`. */
export interface StarterHold {
	lastActive: string;
	age: string;
	url: string;
}

/** A contributor PR's security pass on its head and current body, as `quest status` reports it. */
export const SECURITY_PASSES = ["clear", "failed", "stale-body", "missing"] as const;
export type SecurityPass = (typeof SECURITY_PASSES)[number];

/** Everything `quest status` reports about a PR. */
export interface Status {
	url: string;
	/** The PR author and whether they can push to its base, or null when GitHub does not say. */
	author: { login: string; access: "write" | "read" } | null;
	state: "open" | "closed" | "merged";
	draft: boolean;
	head: string;
	mergeable: string;
	mergeState: string;
	reviewDecision: string | null;
	/** `head` is the head it was enabled on, or null when that cannot be told. */
	autoMerge: { method: string; enabledBy: string; enabledAt: string; head: string | null } | null;
	mergeQueue: { state: string; position: number; enqueuedAt: string } | null;
	/**
	 * The latest exit from the merge queue, auto-merge, or `quest land`'s queue, and the reason for it;
	 * null once the PR is queued again.
	 */
	landingStopped: { reason: string; actor: string; at: string } | null;
	checks: { state: string | null; passed: number; failing: Check[]; pending: Check[]; expected: Check[] };
	/** Each reviewer's latest submitted review, oldest first. */
	reviews: Review[];
	/** The online reviewers whose rounds on the head have reached the point where the user decides. */
	checkpoints: { reviewer: string; round: number; url: string }[];
	/**
	 * Null when no writer's passing `quest review` status on a commit of the PR counts for the head.
	 * `localReview` is whether that status attests a local reviewer's round, false only for a low head an older
	 * `quest` passed with none.
	 */
	reviewRecord: (ReviewRecord & { localReview: boolean }) | null;
	/**
	 * Why the check of whether the head only merged the base since a review failed, as without a clone, when that leaves
	 * `reviewRecord` `unknown`: its pass may still count.
	 */
	reviewUnread?: string;
	/**
	 * A contributor PR's security pass: `clear` or `failed` as a writer's `quest review` status on the head itself attests
	 * it for the PR's current body, `stale-body` when the body changed since, and `missing` when no such status names
	 * one. Null for a PR whose author can push.
	 */
	securityPass: SecurityPass | null;
	/**
	 * Whether a contributor PR needs no security pass, as a bot's head in the base repository itself; a field of its own
	 * so a pinned client that predates it drops it and still reads `securityPass`.
	 */
	securityPassExempt: boolean;
	/**
	 * Whether the counted pass attests unsettled decisions
	 * (`pending`) or none (`clear`); absent when no passing review counts, or from a Kixel Quest predating it. Only
	 * `clear` permits automatic merge selection; `pending` never blocks a maintainer's pick.
	 */
	decisions?: "pending" | "clear";
	reactions: Reaction[];
	/** Unresolved review threads, oldest first. */
	threads: Thread[];
	/** What holds the head from landing: unanswered findings on it from online reviewers the base requires, and newer maintainer decisions. */
	signals: Signal[];
	/**
	 * The unsettled `AFK (unsure):` items in the body's `## Decisions`, which `quest merge --land` refuses until
	 * `/quest-back` settles them; absent from a Kixel Quest predating it.
	 */
	afkUnsure?: number;
	holds: HoldFact[];
	starterHold: StarterHold | null;
	/** When work last happened on an open PR, as {@link PullTriage.idleSince} gives it, and how long ago; null once closed. */
	idleSince: string | null;
	idleAge: string | null;
	/** What an open PR waits on; null once closed. */
	idleReason: IdleReason | null;
	/**
	 * Whether a review checkpoint locks an open PR until the user picks, which `idleReason` names only when nothing ahead
	 * of it does; absent from a Kixel Quest predating it.
	 */
	locked?: boolean;
	/** Always empty. Quest v0.32.1 and older require it, and Kixel Quest serves clients pinned that far back. */
	duplicates: [];
}

/** A comment on a PR, or in one of its review threads. */
export interface Comment {
	author: string;
	body: string;
	createdAt: string;
	url: string;
}

/** A submitted review and its body; its inline comments are in its threads. */
export interface PostedReview {
	reviewer: string;
	/** approved, changes_requested, commented, or dismissed. */
	state: string;
	body: string;
	commit: string | null;
	submittedAt: string;
	url: string;
}

/** A review thread on a line of the diff, and its comments, oldest first. */
export interface ReviewThread {
	/** The ID `quest pr comment --thread` and `quest pr resolve` take. */
	id: string;
	path: string;
	/** The line on the current diff, or the original line once outdated. */
	line: number | null;
	outdated: boolean;
	resolved: boolean;
	comments: Comment[];
}

/** A PR's title, body, and discussion, as `quest pr view` prints them. */
export interface PullView {
	url: string;
	title: string;
	author: string;
	state: Status["state"];
	draft: boolean;
	body: string;
	/** Comments on the PR itself, oldest first. */
	comments: Comment[];
	/** Every submitted review, oldest first. */
	reviews: PostedReview[];
	/** Every review thread, resolved ones included, by its first comment. */
	threads: ReviewThread[];
}

/** An open PR, from any head repository, as the claim checks read it. */
export interface OpenPull {
	number: number;
	url: string;
	branch: string;
	/** The branch it merges into. */
	base: string;
	/** The head repository as `owner/repo`, or `null` once a fork is deleted. */
	head: string | null;
	/** The head commit, where GitHub reports it. */
	sha?: string;
	draft: boolean;
	/** Epoch milliseconds. The earliest open PR on a branch holds the claim. */
	created: number;
	/** Epoch milliseconds of the last push, comment, or edit. */
	updated: number;
	/** Its body has a `## Waiting` section, so it waits on the maintainer. */
	handedBack: boolean;
	body: string;
}

/**
 * An open PR's state as one sweep over every open PR reads it, enough to triage without a `quest status` per PR. It
 * trusts nothing: `quest status` still decides whether a review counts or a PR may land.
 */
export interface PullTriage {
	draft: boolean;
	/** The branch it merges into. */
	base: string;
	/** The head branch's name. */
	headRef: string;
	headSha: string;
	/** Null once the author's account is deleted. */
	author: string | null;
	/** ISO time of the last push, comment, edit, or label. */
	updatedAt: string;
	/**
	 * ISO time of the last work on it: its opening, latest push, hold change, `quest review` status, or comment by a
	 * person with a role in the repository. Unlike `updatedAt`, a bot's comment never moves it.
	 */
	idleSince: string;
	/** What it waits on, the first that applies; `actionable` when a session can advance it now. */
	idleReason: IdleReason;
	/** `mergeable`, `conflicting`, or `unknown` while GitHub computes it, as `quest status` reports it. */
	mergeable: string;
	/** Its body has a `## Waiting` section, so it waits on the maintainer. */
	handedBack: boolean;
	/** The unsettled `AFK (unsure):` items in its body's `## Decisions`, which `quest merge --land` refuses. */
	afkUnsure: number;
	/** The hold label on it, such as `quest:active`, if any. */
	hold: string | null;
	/**
	 * ISO time the hold label was last added; null without a hold, or when the event is past the timeline window read,
	 * so a later comment or edit never makes a stale hold look fresh.
	 */
	holdTakenAt: string | null;
	/** Auto-merge is enabled, as `quest merge` does when the base has no merge queue. */
	autoMerge: boolean;
	/** It is in its base's native merge queue. */
	inMergeQueue: boolean;
	/**
	 * The `quest review` commit status on the head, raw: its state (`success`, `failure`, `pending`, `error`) and
	 * description. Advisory only, since anyone with commit-status access can set it; null when the head has none.
	 */
	reviewStatus: { state: string; description: string | null } | null;
}

/**
 * An open PR, its triage state, and the paths it changes, as `quest pr list` prints them. Triage fields are absent
 * from a Kixel Quest predating them.
 */
export interface PullFiles extends Partial<PullTriage> {
	number: number;
	url: string;
	/** Every path the PR adds, changes, or removes; renames list the new path and, at GitHub's REST cap, the old path too. */
	files: string[];
}

/** A held quest branch, and the open PR from it if there is one. */
export interface Claim {
	branch: string;
	/** The PR holding the claim: the earliest open one. */
	url: string | null;
	pull: OpenPull | null;
	/**
	 * The PR author's login when they cannot push to the upstream, so their claim is a contributor's; `null` for a
	 * writer, a claim without a PR, or when GitHub cannot read their permission.
	 */
	contributor: string | null;
}

/** Which branches someone holds, and which landed branches a new claim replaces. */
export interface Holdings {
	/** Sorted by branch. */
	claims: Claim[];
	/**
	 * Branches in the head fork, or upstream without one, whose tip is the head of a merged PR, by
	 * that tip. Their work landed, so they hold nothing and a claim may replace them.
	 */
	landed: Map<string, string>;
}

/** A repository claim branches live in, and its `quest/*` branch tips when the caller already read them. */
export interface ClaimSource {
	repository: Repository;
	tips?: Map<string, string>;
}

/** Where claims live: the upstream repository, and the fork a contributor pushes claims to, if any. */
export interface ClaimSources {
	upstream: ClaimSource;
	/** Absent when claims are pushed upstream. */
	fork?: ClaimSource;
}

/** One line of `quest wait`'s output: when (a timestamp or commit SHA), what, who, and where. */
export interface WaitEvent {
	point: string;
	type: string;
	actor: string;
	url: string;
}

/** One poll of a PR's activity: what is new, in order, and where the next poll resumes. */
export interface WatchPoll {
	events: WaitEvent[];
	/** Opaque to the caller; `quest wait --since` takes it back. */
	cursor: string;
	/** The least time to the next poll GitHub asks for, in milliseconds; 0 for none. */
	pollInterval: number;
}

/** Polls of one PR's activity, each resuming where the last stopped. */
export interface Watch {
	/** Where a wait that times out now resumes: the latest cursor, else the point it started from, once known. */
	readonly resume: string | undefined;
	/** The activity since the last poll, or since the starting point on the first. */
	poll(): Promise<WatchPoll>;
}

/** A PR to open: `branch` in `head` (the repository itself, or a fork of it) onto `base` in `repository`. */
export interface Opening {
	repository: Repository;
	head: Repository;
	branch: string;
	base: string;
	title: string;
	body: string;
	draft: boolean;
}

/** A session's hold on a PR: what it is called, such as its label, and the opaque token naming it. */
export interface Hold {
	label: string;
	token: string;
}

/** How a merge method is named. */
export type Method = "merge" | "squash" | "rebase";

/** What `quest merge` picks: the head the person saw, and how to land it. */
export interface Pick {
	/** The full head SHA, which must still be the PR's head. */
	head: string;
	/** Null for GitHub's default. */
	method: Method | null;
	/** Merge at once, past an ungated base's disabled auto-merge. */
	direct: boolean;
}

/** The disposition GitHub observed for the requested landing head. */
export interface LandingReceipt {
	head: string;
	/** `armed` means auto-merge is enabled. `queued` means a merge queue has the head. */
	outcome: "armed" | "queued" | "merged";
}
