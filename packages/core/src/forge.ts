// The types quest reads from GitHub and writes to it: pull request, check, review, hold, and queue state, claims,
// activity to wait on, and a PR's discussion; and what opening, holding, and picking a PR take and return.

import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { IDLE_REASONS } from "./idle";
import { ASK_FIRST_GATES } from "./reviews";

/** A GitHub repository, by owner and name. */
export interface Repository {
	owner: string;
	repo: string;
}

/** A pull request by its repository and number. */
export interface PullRequest extends Repository {
	number: number;
}

export { InputError, Refusal } from "./errors";

const check = s.object({
	name: s.string(),
	required: s.boolean,
	/** The lowercased check-run conclusion or status, or commit-status state. */
	result: s.string(),
	url: s.nullable(s.string()),
});

/** A check run or commit status on the head, as `quest pr status` prints it. */
export type Check = Infer<typeof check>;

const review = s.object({
	reviewer: s.string(),
	/** approved, changes_requested, commented, or dismissed. */
	state: s.string(),
	/** Whether the review was submitted against the current head. */
	current: s.boolean,
	commit: s.nullable(s.string()),
	submittedAt: s.string(),
	url: s.string(),
});

/** A reviewer's latest submitted review. */
export type Review = Infer<typeof review>;

const reaction = s.object({
	content: s.string(),
	actor: s.string(),
	createdAt: s.string(),
	/** The PR or review reacted to. */
	url: s.string(),
});

/** A reaction on the PR or one of its reviews. */
export type Reaction = Infer<typeof reaction>;

const thread = s.object({
	id: s.string(),
	path: s.string(),
	/** The line on the current diff, or the original line once outdated. */
	line: s.nullable(s.number()),
	outdated: s.boolean,
	lastAuthor: s.string(),
	/** The thread's latest comment. */
	url: s.string(),
});

/** An unresolved review thread. */
export type Thread = Infer<typeof thread>;

const reviewRecord = s.object({
	state: s.enum(["current", "diff-identical", "stale", "unknown"]),
	head: s.string(),
});

/**
 * The commit holding the review that counts, which a passing `quest review` status of a user who can push attests.
 * `current` is the PR's head; `diff-identical` an earlier commit whose diff from the base (`git diff <base>...<sha>`)
 * matches the head's, or that the head only merged the base since, each merge the clean merge of its parents, but for
 * the base's `[land.generated]` files on a writer's PR; `stale` one whose diff differs otherwise; `unknown` one that
 * cannot be compared, such as a diff too large to render.
 */
export type ReviewRecord = Infer<typeof reviewRecord>;

const signal = s.object({
	/** `finding`: on the head, from an online reviewer the base requires. `decision`: a marked comment newer than the head's commit. */
	kind: s.enum(["finding", "decision"]),
	/** The review, thread, or comment that raised it. */
	url: s.string(),
	author: s.string(),
	/** The finding's title or thread's first line, or the decision's first line. */
	text: s.string(),
});

/** One signal on a PR's head that holds it from landing until it is fixed or answered. */
export type Signal = Infer<typeof signal>;

const holdFact = s.object({
	label: s.string(),
	/** Null when the acquisition is older than the available timeline. */
	token: s.nullable(s.string()),
	takenAt: s.nullable(s.string()),
	age: s.nullable(s.string()),
	/** GitHub's verified event URL; the opaque token is not a browser anchor. */
	eventUrl: s.nullable(s.string()),
});

/** A hold label on a PR, and the event that took it when the timeline still shows it. */
export type HoldFact = Infer<typeof holdFact>;

const starterHold = s.object({
	lastActive: s.string(),
	age: s.string(),
	url: s.string(),
});

/** A draft its starter still holds: one not handed back with `## Waiting`. */
export type StarterHold = Infer<typeof starterHold>;

/** The account GitHub says holds the PR and the session recorded for that acquisition, if known. */
const holder = s.object({ owner: s.nullable(s.string()), session: s.nullable(s.string()) });

/** A contributor PR's security pass on its head and current body, as `quest pr status` reports it. */
const SECURITY_PASSES = ["clear", "failed", "stale-body", "missing"] as const;
export type SecurityPass = (typeof SECURITY_PASSES)[number];

const pullState = s.enum(["open", "closed", "merged"]);

/** What `quest pr status --json` prints of each PR. */
export const status = s.object({
	url: s.string(),
	/** The PR author and whether they can push to its base, or null when GitHub does not say. */
	author: s.nullable(s.object({ login: s.string(), access: s.enum(["write", "read"]) })),
	state: pullState,
	draft: s.boolean,
	head: s.string(),
	mergeable: s.string(),
	mergeState: s.string(),
	reviewDecision: s.nullable(s.string()),
	/** `head` is the head it was enabled on, or null when that cannot be told. */
	autoMerge: s.nullable(
		s.object({ method: s.string(), enabledBy: s.string(), enabledAt: s.string(), head: s.nullable(s.string()) }),
	),
	mergeQueue: s.nullable(s.object({ state: s.string(), position: s.number(), enqueuedAt: s.string() })),
	/**
	 * The latest exit from the merge queue, auto-merge, or `quest land`'s queue, and the reason for it;
	 * null once the PR is queued again. A manual exit requires a new pick.
	 */
	landingStopped: s.nullable(
		s.object({
			reason: s.string(),
			actor: s.string(),
			at: s.string(),
			/** The head at the stop, or null when GitHub's push activity cannot establish it. */
			head: s.nullable(s.string()),
			/** A required check (or verified review for a review stop) passed on this head after the stop. */
			rerun: s.boolean,
		}),
	),
	checks: s.object({
		state: s.nullable(s.string()),
		passed: s.number(),
		failing: s.array(check),
		pending: s.array(check),
		expected: s.array(check),
	}),
	/** Each reviewer's latest submitted review, oldest first. */
	reviews: s.array(review),
	/** The online reviewers whose rounds on the head have reached the point where the user decides. */
	checkpoints: s.array(s.object({ reviewer: s.string(), round: s.number(), url: s.string() })),
	/**
	 * Null when no writer's passing `quest review` status on a commit of the PR counts for the head.
	 * `localReview` is whether that status attests a local reviewer's round, false only for a low head an older
	 * `quest` passed with none. `askFirst` is the `Ask first` gates it attests the head trips, null when it attests
	 * nothing about them, as one an older `quest` set.
	 */
	reviewRecord: s.nullable(
		s.object({ ...reviewRecord.shape, localReview: s.boolean, askFirst: s.nullable(s.array(s.enum(ASK_FIRST_GATES))) }),
	),
	/**
	 * Why the check of whether the head only merged the base since a review failed, as without a clone, when that leaves
	 * `reviewRecord` `unknown`: its pass may still count.
	 */
	reviewUnread: s.optional(s.string()),
	/**
	 * A contributor PR's security pass: `clear` or `failed` as a writer's `quest review` status on the head itself attests
	 * it for the PR's current body, `stale-body` when the body changed since, and `missing` when no such status names
	 * one. Null for a PR whose author can push.
	 */
	securityPass: s.nullable(s.enum(SECURITY_PASSES)),
	/**
	 * Whether a contributor PR needs no security pass, as a bot's head in the base repository itself; a field of its own
	 * so a pinned client that predates it drops it and still reads `securityPass`.
	 */
	securityPassExempt: s.boolean,
	/**
	 * Whether the counted pass attests unsettled decisions
	 * (`pending`) or none (`clear`); absent when no passing review counts, or from a Kixel Quest predating it. Only
	 * `clear` permits automatic merge selection; `pending` never blocks a maintainer's pick.
	 */
	decisions: s.optional(s.enum(["pending", "clear"])),
	reactions: s.array(reaction),
	/** Unresolved review threads, oldest first. */
	threads: s.array(thread),
	/** What holds the head from landing: unanswered findings on it from online reviewers the base requires, and newer maintainer decisions. */
	signals: s.array(signal),
	/**
	 * The unsettled `AFK (unsure):` items in the body's `## Decisions`, which `quest pr land` refuses until
	 * `/quest-back` settles them; absent from a Kixel Quest predating it.
	 */
	afkUnsure: s.optional(s.number()),
	/** Whether it carries `quest:awaiting-pick`, so only a person's pick lands it; absent from a Kixel Quest predating it. */
	awaitingPick: s.optional(s.boolean),
	holds: s.array(holdFact),
	starterHold: s.nullable(starterHold),
	holder: s.optional(holder),
	/** When work last happened on an open PR, as {@link PullTriage.idleSince} gives it, and how long ago; null once closed. */
	idleSince: s.nullable(s.string()),
	idleAge: s.nullable(s.string()),
	/** What an open PR waits on; null once closed. */
	idleReason: s.nullable(s.enum(IDLE_REASONS)),
	/**
	 * Whether a review checkpoint locks an open PR until the user picks, which `idleReason` names only when nothing ahead
	 * of it does; absent from a Kixel Quest predating it.
	 */
	locked: s.optional(s.boolean),
	/** Always empty. Quest v0.32.1 and older require it, and Kixel Quest serves clients pinned that far back. */
	duplicates: s.transform(s.array(s.unknown, { max: 0 }), (): [] => []),
});

/** Everything `quest pr status` reports about a PR. */
export type Status = Infer<typeof status>;

/** `write` only for a person GitHub shows can push to the repository; anyone else's text is untrusted data. */
const postAccess = s.enum(["write", "non-writer"]);

const comment = s.object({
	author: s.string(),
	access: postAccess,
	body: s.string(),
	createdAt: s.string(),
	url: s.string(),
});

/** A comment on a PR, or in one of its review threads. */
export type Comment = Infer<typeof comment>;

const postedReview = s.object({
	reviewer: s.string(),
	access: postAccess,
	/** approved, changes_requested, commented, or dismissed. */
	state: s.string(),
	body: s.string(),
	commit: s.nullable(s.string()),
	submittedAt: s.string(),
	url: s.string(),
});

const reviewThread = s.object({
	/** The ID `quest pr comment --thread` and `quest pr resolve` take. */
	id: s.string(),
	path: s.string(),
	/** The line on the current diff, or the original line once outdated. */
	line: s.nullable(s.number()),
	outdated: s.boolean,
	resolved: s.boolean,
	comments: s.array(comment),
});

/** What `quest pr view --json` prints. */
export const pullView = s.object({
	url: s.string(),
	title: s.string(),
	author: s.string(),
	access: postAccess,
	state: pullState,
	draft: s.boolean,
	body: s.string(),
	/** Comments on the PR itself, oldest first. */
	comments: s.array(comment),
	/** Every submitted review, oldest first. */
	reviews: s.array(postedReview),
	/** Every review thread, resolved ones included, by its first comment. */
	threads: s.array(reviewThread),
});

/** A PR's title, body, and discussion, as `quest pr view` prints them. */
export type PullView = Infer<typeof pullView>;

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

const pullTriage = s.object({
	draft: s.boolean,
	/** The branch it merges into. */
	base: s.string(),
	/** The head branch's name. */
	headRef: s.string(),
	headSha: s.string(),
	/** Null once the author's account is deleted. */
	author: s.nullable(s.string()),
	/** ISO time of the last push, comment, edit, or label. */
	updatedAt: s.string(),
	/**
	 * ISO time of the last work on it: its opening, latest push, hold change, `quest review` status, or comment by a
	 * person with a role in the repository. Unlike `updatedAt`, a bot's comment never moves it.
	 */
	idleSince: s.string(),
	/** What it waits on, the first that applies; `actionable` when a session can advance it now. */
	idleReason: s.enum(IDLE_REASONS),
	/** `mergeable`, `conflicting`, or `unknown` while GitHub computes it, as `quest pr status` reports it. */
	mergeable: s.string(),
	/** Its body has a `## Waiting` section, so it waits on the maintainer. */
	handedBack: s.boolean,
	/** The unsettled `AFK (unsure):` items in its body's `## Decisions`, which `quest pr land` refuses. */
	afkUnsure: s.number(),
	/** The hold label on it, such as `quest:active`, if any. */
	hold: s.nullable(s.string()),
	/**
	 * ISO time the hold label was last added; null without a hold, or when the event is past the timeline window read,
	 * so a later comment or edit never makes a stale hold look fresh.
	 */
	holdTakenAt: s.nullable(s.string()),
	holder: s.optional(holder),
	/** Auto-merge is enabled, as `quest pr land` does when the base has no merge queue. */
	autoMerge: s.boolean,
	/** It is in its base's native merge queue. */
	inMergeQueue: s.boolean,
	/**
	 * The `quest review` commit status on the head, raw: its state (`success`, `failure`, `pending`, `error`) and
	 * description. Advisory only, since anyone with commit-status access can set it; null when the head has none.
	 */
	reviewStatus: s.nullable(s.object({ state: s.string(), description: s.nullable(s.string()) })),
});

/**
 * An open PR's state as one sweep over every open PR reads it, enough to triage without a `quest pr status` per PR. It
 * trusts nothing: `quest pr status` still decides whether a review counts or a PR may land.
 */
export type PullTriage = Infer<typeof pullTriage>;

/** What a PR's diff does to a path; anything GitHub calls neither added, removed, nor renamed is `modified`. */
const fileChange = s.enum(["added", "modified", "removed", "renamed"]);
export type FileChange = Infer<typeof fileChange>;

/** What `quest pr list --json` prints of each PR. */
export const pullFiles = s.object({
	...s.partial(pullTriage.shape),
	number: s.number(),
	url: s.string(),
	/** Every path the PR adds, changes, or removes; renames list the new path and, at GitHub's REST cap, the old path too. */
	files: s.array(s.string()),
	/** What it does to each of `files`. */
	changes: s.record(s.string(), fileChange),
});

/**
 * An open PR, its triage state, and the paths it changes, as `quest pr list` prints them. Triage fields are absent
 * from a Kixel Quest predating them.
 */
export type PullFiles = Infer<typeof pullFiles>;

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
	/** Open PRs and their authors when a caller already read this source's sweep. */
	pulls?: { pull: OpenPull; author: string | null }[];
}

/** Where claims live: the upstream repository, and the fork a contributor pushes claims to, if any. */
export interface ClaimSources {
	upstream: ClaimSource;
	/** Absent when claims are pushed upstream. */
	fork?: ClaimSource;
}

/** One line of `quest wait pr`'s output: when (a timestamp or commit SHA), what, who, and where. */
export interface WaitEvent {
	point: string;
	type: string;
	actor: string;
	url: string;
}

/** One poll of a PR's activity: what is new, in order, and where the next poll resumes. */
export interface WatchPoll {
	events: WaitEvent[];
	/** Opaque to the caller; `quest wait pr --since` takes it back. */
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

/** What `quest pr land` picks: the head the person saw, and how to land it. */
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
