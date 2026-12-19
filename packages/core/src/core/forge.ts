// What quest reads from and writes to a forge, as interfaces with a backend per forge: pull request, check, review,
// hold, and queue state, claims, activity to wait on, and a PR's discussion; and opening, editing, readying, commenting on, holding,
// and picking PRs. The reads' types are the wire format Kixel Quest serves them in, so both sides parse the same shapes
// and neither guesses. Writes go to the forge itself, so they have no wire.
import { SIZES, storedSize } from "./doc";
import type { SpendStatus } from "./spend";
import {
	ACCEPTED_BY,
	type CarriedRun,
	type FindingOutcome,
	type FindingRef,
	parseCheckpoint,
	parseReviewDecision,
	type PostedCarry,
	type PostedDispute,
	type PostedRuling,
	type PostedFinding,
	type PostedRisk,
	type PostedRound,
	RULINGS,
	RUN_OUTCOMES,
	type ReviewRun,
	type ReviewedRun,
	SEATS,
	SETTLED,
	SEVERITIES,
	TIERS,
	type Tier,
} from "./reviews";

/** A repository on its forge, by owner and name. */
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

/** The forge or a claim refused the request, such as someone else holding the PR; distinct from a failure. */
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
 * matches the head's, or that the head only merged the base since, each merge the clean merge of its parents as
 * `BaseMerges` checks it; `stale` one whose diff differs otherwise; `unknown` one the forge cannot compare, such as a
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
	/** The forge's verified event URL; the opaque token is not a browser anchor. */
	eventUrl: string | null;
}

/** A draft its starter still holds: one not handed back with `## Waiting`. */
export interface StarterHold {
	lastActive: string;
	age: string;
	url: string;
}

/** The outcomes a `quest review` status may say are unrecorded: all but `findings open`, whose status is final. */
export const UNRECORDED_OUTCOMES = ["passed", "passed with no local reviewer", "findings accepted"] as const;
export type UnrecordedOutcome = (typeof UNRECORDED_OUTCOMES)[number];

/** A contributor PR's security pass on its head and current body, as `quest status` reports it. */
export const SECURITY_PASSES = ["clear", "failed", "stale-body", "missing"] as const;
export type SecurityPass = (typeof SECURITY_PASSES)[number];

/** Everything `quest status` reports about a PR. */
export interface Status {
	url: string;
	/** The PR author and whether they can push to its base, or null when the forge does not say. */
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
	checks: { state: string | null; passed: number; failing: Check[]; pending: Check[] };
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
	 * The `quest review` status counting for the head that says its run passed but its post is not yet stored: the
	 * commit it is on, its outcome, and its GitHub node ID. `stored` is whether Kixel Quest holds a post naming that
	 * status, so only its success write is missing, or null where the forge cannot tell, as GitHub cannot.
	 */
	unrecorded: { oid: string; outcome: UnrecordedOutcome; status: string; stored: boolean | null } | null;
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
	/** Non-coordinator lifetime PR spend against its per-size cap, when Kixel Quest query access is configured. */
	spend?: SpendStatus;
	holds: HoldFact[];
	starterHold: StarterHold | null;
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
	/** The head commit, where the forge reports it. */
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

/** One harness, model, and effort that wrote a PR, with what its sessions cost at API list price in USD. */
export interface Writer {
	harness: string;
	/** Null for the cost no model was recorded for. */
	model: string | null;
	effort: string | null;
	/** The writer A/B arm its quest drew, if any. */
	arm: string | null;
	cost: number;
	/** False when the cost is a lower bound, as {@link ModelSpend}'s. */
	complete: boolean;
}

/** A PR's posted review runs, in the order Kixel Quest accepted them, and the outcomes its posted findings settled on. */
export interface PostedReviews {
	number: number;
	/** Each run as `quest review` posted it. */
	runs: ReviewRun[];
	/** Each posted finding's current outcome, where one settled it; a finding without one is still open. */
	outcomes: FindingOutcome[];
}

/** One page of {@link PostedReviews}, each PR whole, by number. */
export interface ReviewsPage {
	pulls: PostedReviews[];
	/** The cursor for the following page, or null on the last. */
	next: string | null;
}

/** The most PRs one `reviews` read names. */
export const REVIEWS_WINDOW = 500;

/** A held quest branch, and the open PR from it if there is one. */
export interface Claim {
	branch: string;
	/** The PR holding the claim: the earliest open one. */
	url: string | null;
	pull: OpenPull | null;
	/**
	 * The PR author's login when they cannot push to the upstream, so their claim is a contributor's; `null` for a
	 * writer, a claim without a PR, or when the forge cannot read their permission.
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
	/** The least time to the next poll the forge asks for, in milliseconds; 0 for none. */
	pollInterval: number;
}

/** A forge's answer, and the time of the newest webhook behind it, or null for a live read from the forge itself. */
export interface Answer<T> {
	value: T;
	asOf: string | null;
}

/** Polls of one PR's activity, each resuming where the last stopped. */
export interface Watch {
	/** Where a wait that times out now resumes: the latest cursor, else the point it started from, once known. */
	readonly resume: string | undefined;
	/** The activity since the last poll, or since the starting point on the first. */
	poll(): Promise<Answer<WatchPoll>>;
}

/** Where a watch starts, and when it gives up: epoch milliseconds, or Infinity. */
export interface WatchOptions {
	/** An ISO timestamp, a pushed SHA, or a cursor; the head's push time when absent. */
	since?: string;
	deadline: number;
	/** When the wait began, epoch milliseconds; where a backend resumes before it knows the head. Now when absent. */
	started?: number;
}

/** The reads quest makes of a forge. */
export interface Forge {
	/** What it is called in messages, such as `GitHub`. */
	readonly name: string;
	/** The person reading: whose own activity `quest wait` ignores, whichever credential serves the reads. */
	viewer(): Promise<string>;
	/** A PR's state, as `quest status` prints it. */
	status(pull: PullRequest): Promise<Answer<Status>>;
	/** Each of `pulls`' state, in order, as {@link status} reads it, failing whole if any read fails. */
	statuses(pulls: PullRequest[]): Promise<Answer<Status>[]>;
	/** Every open PR in `repository`, from any head repository. */
	pulls(repository: Repository): Promise<Answer<OpenPull[]>>;
	/** Every open PR in `repository` with the paths it changes, by number. */
	files(repository: Repository): Promise<Answer<PullFiles[]>>;
	/** Which of `branches` someone holds, as `quest start` decides it. */
	held(sources: ClaimSources, branches: string[]): Promise<Answer<Holdings>>;
	/** Polls of a PR's activity, starting from `options.since`. */
	watch(pull: PullRequest, options: WatchOptions): Watch;
	/** Polls of queued PRs' landing state until any merges, closes, leaves the queue, or moves its pinned head. */
	watchLanding(pulls: PullRequest[], options: { deadline: number }): Watch;
	/** A PR's title, body, comments, reviews, and review threads. */
	view(pull: PullRequest): Promise<Answer<PullView>>;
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
	/** Null for the forge's default. */
	method: Method | null;
	/** Merge at once, past an ungated base's disabled auto-merge. */
	direct: boolean;
}

/** The disposition the forge observed for the requested landing head. */
export interface LandingReceipt {
	head: string;
	/** `armed` means auto-merge is enabled. `queued` means a merge queue has the head. */
	outcome: "armed" | "queued" | "merged";
}

/**
 * The writes quest makes to a forge. A refusal the caller should report rather than retry, such as another session
 * holding the PR, is a `Refusal`.
 */
export interface ForgeWrites {
	/** Open a PR, returned as `pulls` lists it. A forge that keeps claims refuses a second open PR on a quest branch. */
	open(opening: Opening): Promise<OpenPull>;
	/** Close a PR without merging it. */
	close(pull: PullRequest): Promise<void>;
	/** Replace a PR's title, body, or both; null keeps one. */
	edit(pull: PullRequest, change: { title: string | null; body: string | null }): Promise<void>;
	/** Comment on a PR, or reply in the review thread `thread` names; returns the comment's URL. */
	comment(pull: PullRequest, comment: { body: string; thread: string | null }): Promise<string>;
	/** Resolve the review thread `thread` names, as `quest status` lists its ID. */
	resolve(pull: PullRequest, thread: string): Promise<void>;
	/**
	 * Take a PR for this session, or with `token` keep the hold it names. Refuses while the PR is merged or closed,
	 * another session holds it, or it is a draft its starter still holds. GitHub returns null for a fork author
	 * who cannot label their PR and did not supply a token.
	 */
	hold(pull: PullRequest, token: string | null): Promise<Hold | null>;
	/**
	 * Mark a draft ready for review. With `token`, as the session holding it: also drop its body's `## Waiting`
	 * section, keeping the hold it returns. Without one, it refuses while any session holds the PR.
	 */
	ready(pull: PullRequest, token: string | null): Promise<Hold | null>;
	/** Give up the hold `token` names; one already gone counts as given up. Works on a merged or closed PR too. */
	release(pull: PullRequest, token: string): Promise<Hold>;
	/** Land the PR's head or request its landing, returning the observed disposition. */
	pick(pull: PullRequest, pick: Pick): Promise<LandingReceipt>;
}

/** Each call Kixel Quest serves at `POST /forge/<call>`: the request it takes and the value it answers. */
export interface ForgeCalls {
	status: { request: { pull: PullRequest }; value: Status };
	pulls: { request: { repository: Repository }; value: OpenPull[] };
	files: { request: { repository: Repository }; value: PullFiles[] };
	held: { request: { sources: ClaimSources; branches: string[] }; value: Holdings };
	/** `from` is a `--since` point or a cursor; null starts at the head's push time. */
	watch: { request: { pull: PullRequest; from: string | null }; value: WatchPoll };
	view: { request: { pull: PullRequest }; value: PullView };
	/** Who wrote a PR, largest cost first. Only Kixel Quest answers it, as GitHub records no writer. */
	writers: { request: { pull: PullRequest }; value: Writer[] };
	/**
	 * The posted reviews of those of `numbers` (at most {@link REVIEWS_WINDOW}) that have any, by number. `cursor` is
	 * null for the first page, then each page's `next`. Kixel Quest sets the page size, and refuses the read with a 503
	 * while any run of the window is one it no longer holds whole. Only Kixel Quest answers it, as GitHub holds no
	 * posted review.
	 */
	reviews: { request: { repository: Repository; numbers: number[]; cursor: string | null }; value: ReviewsPage };
}

/** A call Kixel Quest serves. */
export type ForgeCall = keyof ForgeCalls;

/** The reads, which are every call, as their paths name them. */
export const FORGE_READS = [
	"status",
	"pulls",
	"files",
	"held",
	"watch",
	"view",
	"writers",
	"reviews",
] as const satisfies readonly ForgeCall[];

/** `GET /forge`: the person a token names and the repositories, as lowercase `owner/repo`, read through Kixel Quest. */
export interface ForgeInfo {
	login: string;
	repositories: string[];
	/** Canonical short slugs by lowercase owner/repo, when the Worker has assigned them. */
	slugs?: Record<string, string>;
}

/** `value` as JSON: maps become objects. */
export function forgeJson(value: unknown): string {
	return JSON.stringify(value, (_, entry: unknown) => (entry instanceof Map ? Object.fromEntries(entry) : entry));
}

// Kixel Quest follows quest's main, so it and a repository's pinned client may each run a quest the other predates.
// Answers therefore drop fields the client does not know, and fill each field added since the wire's first release
// (quest v0.22.0), when absent, with a default that fails closed. A new value of a known field, such as another
// review state, still fails an older client, so carry new facts in new fields. Requests stay strict: a field the
// server does not know may carry intent, such as a fork to read claims from, that must not be dropped.

/** A `GET /forge` answer, dropping unknown fields and failing on any missing or ill-typed one. */
export function parseForgeInfo(value: unknown): ForgeInfo {
	return info(value, "info", false);
}

/** A request for `call`, failing on any missing, extra, or ill-typed field. */
export function parseForgeRequest<C extends ForgeCall>(call: C, value: unknown): ForgeCalls[C]["request"] {
	return REQUESTS[call](value, "request", true) as ForgeCalls[C]["request"];
}

/** An answer to `call`, dropping unknown fields, defaulting later ones, and failing on any other missing or ill-typed one. */
export function parseForgeAnswer<C extends ForgeCall>(call: C, value: unknown): Answer<ForgeCalls[C]["value"]> {
	return answer(VALUES[call])(value, "answer", false) as Answer<ForgeCalls[C]["value"]>;
}

/**
 * Parses untrusted JSON at a path named for its error, such as `answer.value.checks`; `strict` refuses unknown fields
 * rather than dropping them.
 */
type Parse<T> = (value: unknown, at: string, strict: boolean) => T;

const fail = (at: string, expected: string): never => {
	throw new Error(`malformed forge ${at}: expected ${expected}`);
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const string: Parse<string> = (value, at) => (typeof value === "string" ? value : fail(at, "a string"));
const name: Parse<string> = (value, at) => (typeof value === "string" && value !== "" ? value : fail(at, "a name"));
const boolean: Parse<boolean> = (value, at) => (typeof value === "boolean" ? value : fail(at, "a boolean"));
const count: Parse<number> = (value, at) =>
	Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : fail(at, "a count");
const cost: Parse<number> = (value, at) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail(at, "a cost");
const time: Parse<string> = (value, at) =>
	typeof value === "string" &&
	/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
	!Number.isNaN(Date.parse(value))
		? value
		: fail(at, "an ISO 8601 timestamp");
const oneOf =
	<T extends string>(options: readonly T[]): Parse<T> =>
	(value, at) =>
		options.includes(value as T) ? (value as T) : fail(at, `one of ${options.join(", ")}`);
const nullable =
	<T>(parse: Parse<T>): Parse<T | null> =>
	(value, at, strict) =>
		value === null ? null : parse(value, at, strict);
const list =
	<T>(parse: Parse<T>): Parse<T[]> =>
	(value, at, strict) =>
		Array.isArray(value)
			? value.map((entry, index) => parse(entry, `${at}[${index}]`, strict))
			: fail(at, "a list");
/** An object of these fields, rebuilt in their order so JSON output stays deterministic and drops unknown ones. */
const shape =
	<T>(fields: { [K in keyof T]-?: Parse<T[K]> }): Parse<T> =>
	(value, at, strict) => {
		if (!isRecord(value)) return fail(at, "an object");
		const extra = Object.keys(value).find((key) => !Object.hasOwn(fields, key));
		if (strict && extra !== undefined) fail(`${at}.${extra}`, "no such field");
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(fields) as (keyof T & string)[]) {
			const field = (fields as Record<string, Parse<unknown>>)[key]!;
			const absent = optional.get(field);
			if (Object.hasOwn(value, key)) out[key] = field(value[key], `${at}.${key}`, strict);
			else if (absent === undefined) fail(`${at}.${key}`, "a value");
			else if (absent.length > 0) out[key] = absent[0];
		}
		return out as T;
	};
/** Fields a shape may leave out, each with the value it takes when absent, if any. */
const optional = new WeakMap<Parse<unknown>, [] | [unknown]>();
/**
 * A field a shape may leave out: absent, or else `fallback`, for a field answers gained after the wire's first
 * release. The fallback is the value that permits the least, since an older server never decided it.
 */
function maybe<T>(parse: Parse<T>): Parse<T | undefined>;
function maybe<T extends boolean | string | object | null>(
	parse: Parse<T>,
	fallback: T extends object ? null : T,
): Parse<T>;
function maybe<T>(parse: Parse<T>, ...fallback: [] | [unknown]): Parse<T | undefined> {
	const parsed: Parse<T | undefined> = (value, at, strict) => parse(value, at, strict);
	optional.set(parsed, fallback);
	return parsed;
}
/** `Status.duplicates`: any list, read as empty, and empty where a server or cached row leaves it out. */
const noDuplicates: Parse<[]> = (value, at) => (Array.isArray(value) ? [] : fail(at, "a list"));
optional.set(noDuplicates, [[]]);
/** A JSON object of names to values, as a map. */
const mapOf =
	(key: Parse<string>, entry: Parse<string>): Parse<Map<string, string>> =>
	(value, at, strict) => {
		if (!isRecord(value)) return fail(at, "an object");
		return new Map(
			Object.entries(value).map(([k, v]) => [key(k, `${at} key`, strict), entry(v, `${at}.${k}`, strict)]),
		);
	};

const sha: Parse<string> = (value, at) =>
	typeof value === "string" && /^[0-9a-f]{40}$/.test(value) ? value : fail(at, "a full commit SHA");
const branch: Parse<string> = (value, at) =>
	typeof value === "string" && value.startsWith("quest/") ? value : fail(at, "a quest branch");
const repository = shape<Repository>({ owner: name, repo: name });
const pullRequest: Parse<PullRequest> = (value, at, strict) => {
	const pull = shape<PullRequest>({ owner: name, repo: name, number: count })(value, at, strict);
	return pull.number > 0 ? pull : fail(`${at}.number`, "a PR number");
};
const check = shape<Check>({ name: string, required: boolean, result: string, url: nullable(string) });
const reviewStates = ["current", "diff-identical", "stale", "unknown"] as const;
const tier = oneOf<Tier>(TIERS);

const statusFields = shape<Status>({
	url: string,
	// A server older than this field sends none, which prints as `author -`.
	author: maybe(
		nullable(shape<NonNullable<Status["author"]>>({ login: string, access: oneOf(["write", "read"] as const) })),
		null,
	),
	state: oneOf(["open", "closed", "merged"]),
	draft: boolean,
	head: string,
	mergeable: string,
	mergeState: string,
	reviewDecision: nullable(string),
	autoMerge: nullable(
		shape<NonNullable<Status["autoMerge"]>>({
			method: string,
			enabledBy: string,
			enabledAt: time,
			head: nullable(string),
		}),
	),
	mergeQueue: nullable(
		shape<NonNullable<Status["mergeQueue"]>>({ state: string, position: count, enqueuedAt: time }),
	),
	landingStopped: nullable(shape<NonNullable<Status["landingStopped"]>>({ reason: string, actor: string, at: time })),
	checks: shape<Status["checks"]>({
		state: nullable(string),
		passed: count,
		failing: list(check),
		pending: list(check),
	}),
	reviews: list(
		shape<Review>({
			reviewer: string,
			state: string,
			current: boolean,
			commit: nullable(string),
			submittedAt: time,
			url: string,
		}),
	),
	checkpoints: list(shape<Status["checkpoints"][number]>({ reviewer: string, round: count, url: string })),
	reviewRecord: nullable(
		shape<NonNullable<Status["reviewRecord"]>>({ state: oneOf(reviewStates), head: string, localReview: boolean }),
	),
	// A server older than this field sends none.
	unrecorded: maybe(
		nullable(
			shape<NonNullable<Status["unrecorded"]>>({
				oid: string,
				outcome: oneOf(UNRECORDED_OUTCOMES),
				status: string,
				stored: nullable(boolean),
			}),
		),
		null,
	),
	// A server older than this field sends none.
	securityPass: maybe(nullable(oneOf(SECURITY_PASSES)), null),
	// A server older than this field sends none, and the client then reads `securityPass` alone.
	securityPassExempt: maybe(boolean, false),
	reactions: list(shape<Reaction>({ content: string, actor: string, createdAt: time, url: string })),
	threads: list(
		shape<Thread>({
			id: string,
			path: string,
			line: nullable(count),
			outdated: boolean,
			lastAuthor: string,
			url: string,
		}),
	),
	signals: list(shape<Signal>({ kind: oneOf(["finding", "decision"]), url: string, author: string, text: string })),
	// A server older than this field sends none, which prints no `afk-unsure` line.
	afkUnsure: maybe(count),
	spend: maybe(
		shape<SpendStatus>({
			usd: (value, at) =>
				typeof value === "number" && Number.isFinite(value) && value >= 0
					? value
					: fail(at, "a non-negative number"),
			cap: (value, at) =>
				typeof value === "number" && Number.isFinite(value) && value > 0
					? value
					: fail(at, "a positive number"),
			size: nullable(oneOf(SIZES)),
			exceeded: boolean,
		}),
	),
	holds: list(
		shape<HoldFact>({
			label: string,
			token: nullable(string),
			takenAt: nullable(time),
			age: nullable(string),
			eventUrl: nullable(string),
		}),
	),
	starterHold: nullable(shape<StarterHold>({ lastActive: time, age: string, url: string })),
	duplicates: noDuplicates,
	// Last, as a GitHub read sets it after the rest. A server older than this field sends none, which reads as unknown.
	decisions: maybe(oneOf(["pending", "clear"] as const)),
});

/**
 * A server older than #868, which sends a review record without `localReview`, counted records no maintainer's
 * `quest review` status attests: that record counts for no head.
 */
const status: Parse<Status> = (value, at, strict) =>
	statusFields(
		isRecord(value) && isRecord(value.reviewRecord) && !Object.hasOwn(value.reviewRecord, "localReview")
			? { ...value, reviewRecord: null }
			: value,
		at,
		strict,
	);

const openPull = shape<OpenPull>({
	number: count,
	url: string,
	branch: name,
	base: name,
	head: nullable(name),
	sha: maybe(sha),
	draft: boolean,
	created: count,
	updated: count,
	handedBack: boolean,
	body: string,
});

const writer = shape<Writer>({
	harness: name,
	model: nullable(name),
	effort: nullable(name),
	arm: nullable(name),
	cost,
	complete: boolean,
});

const postedFinding = shape<PostedFinding>({
	path: string,
	start: nullable(count),
	end: nullable(count),
	severity: oneOf(SEVERITIES),
	title: string,
	body: maybe(string),
});

/** A run as the wire lists its fields, which {@link reviewRun} splits into a reviewed or a carried run. */
const listedRun = shape<ReviewedRun & { carried?: PostedCarry }>({
	repository: name,
	number: count,
	head: sha,
	authorAccess: maybe(oneOf(["read", "write"] as const)),
	changedRules: maybe(boolean),
	changedCodeowners: maybe(boolean),
	changedGithub: maybe(boolean),
	decisions: maybe(list((value, _at, strict) => parseReviewDecision(value, strict))),
	coveredStatuses: maybe(list(name)),
	base: shape<ReviewRun["base"]>({ ref: name, sha }),
	// A run that set no tier has none.
	risk: maybe(
		shape<PostedRisk>({
			tier,
			reason: string,
			classified: tier,
			classifier: nullable(
				shape<NonNullable<PostedRisk["classifier"]>>({
					harness: name,
					model: name,
					effort: name,
					session: name,
				}),
			),
			riskFile: nullable(name),
		}),
	),
	outcome: oneOf(RUN_OUTCOMES),
	acceptedBy: maybe(oneOf(ACCEPTED_BY)),
	rounds: list(
		shape<PostedRound>({
			harness: name,
			model: name,
			effort: name,
			seat: oneOf(SEATS),
			session: name,
			round: count,
			score: nullable(count),
			rationale: nullable(string),
			findings: list(postedFinding),
			notes: maybe(list(postedFinding)),
		}),
	),
	level: maybe((value, at, strict) => oneOf(SIZES)(storedSize(value), at, strict)),
	checkpoint: maybe((value, _at, strict) => parseCheckpoint(value, strict)),
	disputes: maybe(
		list(
			shape<PostedDispute>({
				roundId: name,
				finding: count,
				path: string,
				start: nullable(count),
				end: nullable(count),
				title: string,
				body: string,
				writer: nullable(
					shape<NonNullable<PostedDispute["writer"]>>({ refutation: string, reviewerReply: string }),
				),
				peer: nullable(
					shape<NonNullable<PostedDispute["peer"]>>({
						harness: name,
						model: name,
						effort: name,
						session: nullable(name),
						refutation: string,
					}),
				),
				ruling: nullable(
					shape<PostedRuling>({
						harness: name,
						model: name,
						effort: name,
						session: name,
						verdict: oneOf(RULINGS),
						irreversible: boolean,
						closed: maybe(boolean),
						reason: string,
					}),
				),
			}),
		),
	),
	rulesVersion: maybe(name),
	order: maybe(count),
	status: maybe(name),
	carried: maybe(shape<PostedCarry>({ from: sha, reason: string })),
});
const reviewRun: Parse<ReviewRun> = (value, at, strict) => {
	const { carried, ...run } = listedRun(value, at, strict);
	if (carried === undefined) return run;
	const { rounds, level, disputes, checkpoint, outcome, ...fields } = run;
	// A carried run repeats an earlier head's pass, so it holds nothing of a review of its own.
	if (
		rounds.length > 0 ||
		level !== undefined ||
		disputes !== undefined ||
		checkpoint !== undefined ||
		outcome === "findings open"
	)
		return fail(at, "a carried run with no rounds, level, disputes, checkpoint, or open findings");
	return { ...fields, outcome, rounds: [], carried } satisfies CarriedRun;
};

const reviewsPage = shape<ReviewsPage>({
	pulls: list(
		shape<PostedReviews>({
			number: count,
			runs: list(reviewRun),
			outcomes: list(
				shape<FindingOutcome>({
					repository: name,
					number: count,
					harness: name,
					session: name,
					round: count,
					finding: count,
					outcome: oneOf(SETTLED),
					reason: string,
					carriedTo: maybe(shape<FindingRef>({ harness: name, session: name, round: count, finding: count })),
				}),
			),
		}),
	),
	next: nullable(name),
});

/** A window of PR numbers: each once, at least one and at most {@link REVIEWS_WINDOW}. */
const numbers: Parse<number[]> = (value, at, strict) => {
	const listed = list(count)(value, at, strict);
	if (listed.length === 0 || listed.length > REVIEWS_WINDOW) fail(at, `1 to ${REVIEWS_WINDOW} PR numbers`);
	if (listed.some((n) => n === 0)) fail(at, "PR numbers");
	if (new Set(listed).size !== listed.length) fail(at, "each PR number once");
	return listed;
};

// Triage fields are optional: a Kixel Quest predating them sends none, and a client then reads their state as unknown.
const pullFiles = shape<PullFiles>({
	number: count,
	url: string,
	draft: maybe(boolean),
	base: maybe(name),
	headRef: maybe(name),
	headSha: maybe(sha),
	author: maybe(nullable(name)),
	updatedAt: maybe(time),
	mergeable: maybe(name),
	handedBack: maybe(boolean),
	afkUnsure: maybe(count),
	hold: maybe(nullable(name)),
	holdTakenAt: maybe(nullable(time)),
	autoMerge: maybe(boolean),
	inMergeQueue: maybe(boolean),
	reviewStatus: maybe(
		nullable(shape<NonNullable<PullFiles["reviewStatus"]>>({ state: name, description: nullable(string) })),
	),
	files: list(name),
});

const comment = shape<Comment>({ author: string, body: string, createdAt: time, url: string });

const pullView = shape<PullView>({
	url: string,
	title: string,
	author: string,
	state: oneOf(["open", "closed", "merged"]),
	draft: boolean,
	body: string,
	comments: list(comment),
	reviews: list(
		shape<PostedReview>({
			reviewer: string,
			state: string,
			body: string,
			commit: nullable(string),
			submittedAt: time,
			url: string,
		}),
	),
	threads: list(
		shape<ReviewThread>({
			id: string,
			path: string,
			line: nullable(count),
			outdated: boolean,
			resolved: boolean,
			comments: list(comment),
		}),
	),
});

const holdings = shape<Holdings>({
	claims: list(
		shape<Claim>({
			branch,
			url: nullable(string),
			pull: nullable(openPull),
			contributor: maybe(nullable(name), null),
		}),
	),
	landed: mapOf(branch, sha),
});

const source = shape<ClaimSource>({ repository, tips: maybe(mapOf(branch, sha)) });

const watchPoll = shape<WatchPoll>({
	events: list(shape<WaitEvent>({ point: name, type: name, actor: name, url: name })),
	cursor: name,
	pollInterval: count,
});

const repoName: Parse<string> = (value, at) =>
	typeof value === "string" && /^[a-z\d._-]+\/[a-z\d._-]+$/.test(value) ? value : fail(at, "a lowercase owner/repo");
const shortSlug: Parse<string> = (value, at) =>
	typeof value === "string" && /^[a-z\d._-]+$/.test(value) && value !== "." && value !== ".."
		? value
		: fail(at, "a lowercase repository slug");
const slugMap = mapOf(repoName, shortSlug);
const info = shape<ForgeInfo>({
	login: name,
	repositories: list(repoName),
	slugs: maybe((value, at, strict) => Object.fromEntries(slugMap(value, at, strict))),
});

const REQUESTS: { [C in ForgeCall]: Parse<ForgeCalls[C]["request"]> } = {
	status: shape({ pull: pullRequest }),
	pulls: shape({ repository }),
	files: shape({ repository }),
	held: shape({
		sources: shape<ClaimSources>({ upstream: source, fork: maybe(source) }),
		branches: list(branch),
	}),
	watch: shape({ pull: pullRequest, from: nullable(name) }),
	view: shape({ pull: pullRequest }),
	writers: shape({ pull: pullRequest }),
	reviews: shape({ repository, numbers, cursor: nullable(name) }),
};

const VALUES: { [C in ForgeCall]: Parse<ForgeCalls[C]["value"]> } = {
	status,
	pulls: list(openPull),
	files: list(pullFiles),
	held: holdings,
	watch: watchPoll,
	view: pullView,
	writers: list(writer),
	reviews: reviewsPage,
};

const answer = <T>(value: Parse<T>): Parse<Answer<T>> => shape<Answer<T>>({ value, asOf: nullable(time) });
