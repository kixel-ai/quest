// The merge queue watcher: notice each PR GitHub's merge queue drops unmerged, record why, and say so on it,
// or, on a base without GitHub's merge queue, run the watcher's own batch-and-bisect queue (`land-queue.ts`).
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { baseMergeReaches } from "@kixel-ai/quest-cli/pr/base-merge";
import { landingCheck } from "@kixel-ai/quest-cli/pr/landed";
import type { Repository, Signal } from "@kixel-ai/quest-core/forge";
import { enabledHead, headBefore } from "@kixel-ai/quest-github/activity";
import {
	array,
	GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	link,
	memoryResponseCache,
	type ObjectValue,
	object,
	string,
	WRITE,
} from "@kixel-ai/quest-github/client";
import { manualPicked, pinned, type Reason } from "@kixel-ai/quest-github/land";
import { lacksApproval } from "@kixel-ai/quest-github/merge";
import { type Carried, describe, manualPicker, readSignals } from "@kixel-ai/quest-github/signals";
import type { QueueFailure as ProtocolQueueFailure } from "@kixel-ai/quest-protocol/queue";
import type { BotRules } from "./bot";
import {
	baseRemote,
	type CandidateCheck,
	type Entry,
	isHeld,
	type LandMethod,
	type Plan,
	pickBlockers,
	readPull,
} from "./land";
import { Alerts, alertTarget } from "./land-alerts";
import { jobLog } from "./land-checks";
import {
	activePollDelay,
	apiDependencies,
	daemonLoop,
	defaultBranch,
	EXCERPT,
	excerpt,
	IDLE_DELAY,
	installationToken,
	interrupted,
	landApp,
	type PassState,
	privateRepository,
	type RateLimit,
	recoverState,
	repositoryId,
	type Shutdown,
	save,
	startDaemon,
	transient,
} from "./land-daemon";
import { Dependabot } from "./land-dependabot";
import { type QueueReporter, queueReporter } from "./land-events";
import { authenticatedRead, Maintenance, pushTokens } from "./land-git";
import { pruneLogs, pruneRecords, reapTransient } from "./land-prune";
import { COLLECTION_ATTEMPTS, carriedOf, post, quoted } from "./land-publish";
import { type ActiveBuild, activeBuildChanged, leaveOwnQueue, type OwnQueue, ownPass } from "./land-queue";
import { unlistedProgress, unsaidProgress } from "./land-queue-kernel";
import {
	advanceRemovals,
	announceDrop,
	endPick,
	HELD,
	type Recovery,
	type Repair,
	readRemoval,
	removalPath,
	requeuedHeads,
} from "./land-recovery";
import { closeSuperseded, type Superseding } from "./land-supersede";
import { failingStepLog, type RunnerFailure, runnerFailure, transientInfraFailure } from "./land-watch-flaky";
import { failedUnits, queueFailureUnits } from "./land-watch-red";

export interface WatchOptions {
	base?: string;
	/** How the own queue lands each PR; GitHub's merge queue applies its own method. */
	method: LandMethod;
	/** Minutes an own-queue build may run before it is dropped as timed out. */
	timeout: number;
	/** Empty for the default, `defaultState`. */
	state: string;
	appId: string;
	generator?: string;
	/** On the own queue, eject fork picks before pushing their build, so a fork's code never reaches a private runner. */
	refuseForks?: boolean;
	/** On the own queue, the most picks one candidate builds and lands together. */
	batchSize: number;
	/** On the own queue, required check contexts produced only on the candidate branch, omitted from PR-head admission. */
	candidateChecks?: readonly CandidateCheck[];
	/** Where to post an alert for each outage the watcher cannot clear, such as a branch GitHub refuses to restore. */
	alertUrl?: string;
	/** On the own queue, request landing for the Dependabot PRs these rules let through. */
	dependabot?: BotRules;
}

/**
 * What a removal means for its pick: the watcher's to take (`fix`), or the end of the pick, left alone
 * until a writer enqueues the PR again: a push since the queue dropped it (`pushed`), a person's
 * removal (`removed`), a hold label another session keeps on it (`held`), or a reason the watcher
 * does not know (`unrecognized`).
 */
type Verdict = "fix" | "pushed" | "removed" | "held" | "unrecognized" | "unknown";

/** A `merge_group` job that failed, or was still running when its checks timed out. */
export interface FailedJob {
	workflow: string;
	workflowId?: number;
	name: string;
	url: string;
	/** Its conclusion, or its status while it had none. */
	conclusion: string;
	/** The first step that failed, if one did. */
	step?: string;
	/** How many of its steps failed, if any did. */
	failures?: number;
	/**
	 * Whether it was cut off mid-step: it concluded `failure` with a `cancelled` step and none that failed, as GitHub
	 * reports a runner's shutdown. A job past its `timeout-minutes`, or cancelled by anyone, concludes `cancelled`.
	 */
	cutOff?: true;
	/** The Quest task units its log reports failed, as `quest: <unit> failed` lines name them, if any. */
	units?: string[];
	/** Additional unit names reserved for queue telemetry, such as generic CI annotations. */
	telemetryUnits?: string[];
}

/** A writer's enqueue, which starts a pick, and its time, which keys the pick's retry history. */
export interface QueuePick {
	by: string;
	at: string;
}

/** One PR the merge queue dropped unmerged, as the watcher recorded it in `recovery-<number>.json`. */
export interface Removal {
	/** The removal event's node ID. */
	event: string;
	at: string;
	number: number;
	/** GitHub's reason, such as `failed_checks`, `checks_timed_out`, `merge_conflict`, or `manual`. */
	reason: string;
	actor: string;
	/** The head the queue dropped. */
	head: string;
	/** The PR's head when the watcher read the removal. */
	current: string;
	pick: QueuePick;
	verdict: Verdict;
	jobs: FailedJob[];
	/** The full log the comment quotes the tail of. */
	log: string;
	/** For a `fix` verdict: the watcher's input, the dropped head as the pick's one entry on the base it was built on. */
	failure?: QueueFailure;
	taken?: "queued" | "armed" | "merged" | "handback" | "ended";
	/** Saved with the outcome so retrying a comment cannot repeat the action. */
	announcement?: { text: string; reason?: Reason };
	failed?: { attempts: number; at: number };
	notice?: { text: string; blocks: string[] };
	repair?: Repair;
	requeuing?: boolean;
	/** Pending until the queue observes the watcher arm, then bound to its exact enabledAt. */
	rearmedAt?: string;
	runner?: RunnerFailure;
	/** The transient infrastructure failure that failed its build, which is no evidence against the runner. */
	transient?: string;
	/** Queue-only failures from required checks without a corresponding Actions job. */
	queueFailures?: ProtocolQueueFailure[];
}

/** A dropped PR's failure for the watcher. The merge queue applies its own method, so its plan names none. */
interface QueueFailure {
	/** The dropped head as the pick's one entry, on the base it was built on. */
	plan: Pick<Plan, "repository" | "base" | "queue" | "eject">;
	reason: Reason;
}

/** The watcher's progress, in `watch.json`. */
interface Progress {
	/** When the last complete pass started, by GitHub's clock; each pass reads the removals since `SETTLE` before it. */
	since: string;
	/**
	 * Per open PR, each removal handled that a pass may still read, by event ID to its time. GitHub can
	 * show a removal late, after a newer one, so each is remembered by ID until it falls out of the window.
	 */
	handled: Record<number, Record<string, string>>;
	/** Per open PR, the armed pick GitHub refused to enqueue on the last pass, so each refusal is reported once. */
	refused?: Record<number, string>;
	/**
	 * Per PR the watcher took out of the queue for a blocker, the comment saying
	 * why that GitHub has not taken yet.
	 */
	unsaid?: Record<
		number,
		{
			id: string;
			pick: string;
			head: string;
			text: string;
			reason: "unanswered_signal" | "afk_unsure" | "changes_requested" | "maintainer_wait" | "caused_by";
			failures: number;
			failedAt?: number;
		}
	>;
	/** Open PRs whose description may supersede others, which their landing closes. */
	superseding?: number[];
	/** Per merged PR of those, the attempts to close what it supersedes that failed. */
	unclosed?: Record<number, NonNullable<Superseding["failed"]>>;
}

/** How far back of the last pass each pass reads again, for an event GitHub shows late. */
export const SETTLE = 10 * 60_000;
/** How long before a removal its `merge_group` runs are looked for, when its enqueue is unknown. */
const LOOKBACK = 24 * 60 * 60_000;
/** Conclusions of a run or job that failed its build. */
const FAILED = ["failure", "timed_out", "startup_failure"];
/** GitHub's removal reasons that the watcher can act on. */
const FIXABLE = ["failed_checks", "checks_timed_out", "merge_conflict"];
/** Merge states of a PR GitHub can enqueue now: its required checks passed and it does not conflict. */
const READY = ["CLEAN", "HAS_HOOKS", "UNSTABLE"];

const REMOVALS = `pageInfo { hasNextPage endCursor }
	nodes {
		... on RemovedFromMergeQueueEvent {
			id createdAt reason actor { login } enqueuer { login }
		}
	}`;

const OPEN = `query($owner: String!, $name: String!, $base: String!, $qualified: String!, $since: DateTime!, $after: String) {
	repository(owner: $owner, name: $name) {
		ref(qualifiedName: $qualified) { target { oid } }
		pullRequests(states: OPEN, baseRefName: $base, first: 50, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				id number url title body isDraft updatedAt headRefOid headRefName maintainerCanModify mergeStateStatus reviewDecision
				headRepository { nameWithOwner }
				labels(first: 100) { nodes { name } }
				mergeQueueEntry { id state enqueuedAt }
				autoMergeRequest { enabledAt commitBody enabledBy { __typename login } }
				commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts {
					totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
				} } } } }
				removals: timelineItems(since: $since, first: 100, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { ${REMOVALS} }
			}
		}
	}
}`;

const MORE_REMOVALS = `query($id: ID!, $since: DateTime!, $after: String) {
	node(id: $id) { ... on PullRequest {
		removals: timelineItems(since: $since, first: 100, after: $after, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { ${REMOVALS} }
	} }
}`;

const ENQUEUES = `query($id: ID!) {
	node(id: $id) { ... on PullRequest {
		timelineItems(last: 100, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT]) {
			nodes { ... on AddedToMergeQueueEvent { createdAt actor { login } enqueuer { login } } }
		}
	} }
}`;

/** GraphQL names a bot `name` as an actor and `name[bot]` as a user, as REST does. */
export const account = (login: string) => login.replace(/\[bot\]$/, "");
export const login = (value: unknown) => (value == null ? "" : string(object(value).login));

/** When `pull` was picked: its auto-merge's arming, else its merge queue entry's, or null when it is in neither. */
const pickedAt = (pull: ObjectValue) =>
	pull.autoMergeRequest != null
		? string(object(pull.autoMergeRequest).enabledAt)
		: pull.mergeQueueEntry != null
			? string(object(pull.mergeQueueEntry).enqueuedAt)
			: null;

/** Every removal on `pull` since `since`, oldest first: its first page, then the rest by node. */
async function removalsOf(github: GitHub, pull: ObjectValue, since: string): Promise<ObjectValue[]> {
	let page = object(pull.removals);
	const nodes = array(page.nodes);
	while (object(page.pageInfo).hasNextPage === true) {
		const data = await github.graphql(MORE_REMOVALS, {
			id: pull.id,
			since,
			after: string(object(page.pageInfo).endCursor),
		});
		page = object(object(data.node).removals);
		nodes.push(...array(page.nodes));
	}
	return nodes.filter((node) => typeof node.id === "string");
}

/**
 * The pick a removal belongs to, and the latest enqueue of any kind, from which its builds are looked
 * for. A pick is the latest enqueue at or before the removal by anyone, the App included, as when a
 * workflow enqueues Dependabot's PRs with its token, except one continuing the watcher's own pick: an
 * App enqueue since that pick began, of a head the watcher put back in the queue for it
 * (`requeuedHeads`), which is the watcher's re-enqueue, GitHub's auto-merge of it, or such a workflow
 * picking the watcher's push, or, once an `unreviewed` handback paused the pick, anyone's enqueue.
 */
async function pickOf(
	github: GitHub,
	id: string,
	removal: ObjectValue,
	head: string,
	app: string,
	own: { pick: string; heads: string[]; paused?: string } | undefined,
): Promise<{ pick: QueuePick; queued?: string }> {
	const at = string(removal.createdAt);
	const data = await github.graphql(ENQUEUES, { id });
	const enqueues = array(object(object(data.node).timelineItems).nodes).filter(
		(node) => typeof node.createdAt === "string" && node.createdAt <= at,
	);
	const continues = own?.heads.includes(head) === true;
	// A pick an `unreviewed` handback paused continues on anyone's enqueue since, which the review's resume is.
	const picks = enqueues.filter(
		(node) =>
			!(
				continues &&
				(account(login(node.actor)) === app || own.paused !== undefined) &&
				string(node.createdAt) > own.pick
			),
	);
	const writer = picks.at(-1);
	const queued = enqueues.at(-1)?.createdAt as string | undefined;
	if (writer)
		return {
			pick: { by: login(writer.enqueuer) || login(writer.actor), at: string(writer.createdAt) },
			...(queued ? { queued } : {}),
		};
	return {
		pick: { by: login(removal.enqueuer), at: continues ? own.pick : (queued ?? at) },
		...(queued ? { queued } : {}),
	};
}

/**
 * Enqueue each armed pick GitHub left out of the merge queue
 * ([community#209348](https://github.com/orgs/community/discussions/209348)): an open PR whose
 * auto-merge was armed, by a writer or by the watcher's own re-enqueue, that is now ready but was
 * neither in the queue nor added to it since. Only the head auto-merge was armed on is enqueued, with
 * `expectedHeadOid` bound to it: GitHub keeps auto-merge across a writer's push, but that push ends the
 * pick, and a head `enabledHead` cannot tell yet waits for the next pass. The PR is read again just
 * before the enqueue, so a request disabled or a PR retargeted since the pass read it is not enqueued,
 * which `expectedHeadOid` alone would not catch, and neither is a PR another session holds. An armed pick whose required
 * checks fail, or that conflicts, is not ready and is left alone. A refusal is reported once per pick
 * and retried each pass; one because GitHub queued the PR first says nothing.
 */
async function enqueueArmed(
	github: GitHub,
	repository: Repository,
	base: string,
	pulls: ObjectValue[],
	progress: Progress,
	state: string,
	note: (text: string) => void,
): Promise<string[]> {
	const output: string[] = [];
	const refused: Record<number, string> = {};
	for (const pull of pulls) {
		github.deps.signal?.throwIfAborted();
		if (pull.autoMergeRequest == null || pull.mergeQueueEntry != null) continue;
		// An armed pick waiting on a required approval is auto-merge's to enqueue once it arrives.
		if (!READY.includes(string(pull.mergeStateStatus)) || lacksApproval(pull.reviewDecision)) continue;
		const number = Number(pull.number);
		const head = string(pull.headRefOid);
		const armed = string(object(pull.autoMergeRequest).enabledAt);
		// Queued since it was armed: GitHub took this pick, and a removal since is the removal handler's.
		const enqueues = array(object(object((await github.graphql(ENQUEUES, { id: pull.id })).node).timelineItems).nodes);
		if (enqueues.some((node) => typeof node.createdAt === "string" && node.createdAt >= armed)) continue;
		if ((await enabledHead(github, pull, note)) !== head) continue;
		const now = await readPull(github, string(pull.id));
		const request = now.autoMergeRequest == null ? null : object(now.autoMergeRequest);
		if (
			now.state !== "OPEN" ||
			string(now.baseRefName) !== base ||
			string(now.headRefOid) !== head ||
			now.mergeQueueEntry != null ||
			request === null ||
			string(request.enabledAt) !== armed ||
			lacksApproval(now.reviewDecision) ||
			// Another session holds it: leave the pick armed, for the next pass once the hold clears.
			isHeld(now)
		)
			continue;
		const carried = carriedOf(state, [now]).get(number);
		const lateRead = await readSignals(
			github,
			repository,
			[number],
			carried ? new Map([[number, carried]]) : undefined,
		);
		const late = lateRead.get(number);
		if (pickEnds(now, late?.head === head ? late.signals : [])) continue;
		try {
			await github.graphql(
				`mutation($id: ID!, $sha: GitObjectID!) {
					enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId }
				}`,
				{ id: pull.id, sha: head },
			);
			output.push(`enqueued ${number} ${head}`);
		} catch (error) {
			if (!(error instanceof GitHubGraphQLError)) throw error;
			// GitHub moved it first, or the head moved since this pass read it: nothing to report.
			const fresh = await readPull(github, string(pull.id));
			if (fresh.mergeQueueEntry != null) continue;
			if (string(fresh.headRefOid) !== head) continue;
			const pick = `${armed} ${head}`;
			refused[number] = pick;
			if (progress.refused?.[number] !== pick) output.push(`refused ${number} ${head}: ${error.message}`);
		}
	}
	progress.refused = refused;
	return output;
}

/** Whether a pick of `pull` ends for `signals` on its head, or for an unsettled `AFK (unsure)` decision that waits on /quest-back. */
type EndingCode = "signal" | "afk_unsure" | "changes_requested" | "maintainer_wait" | "caused_by";
type EndingBlocker = Omit<ReturnType<typeof pickBlockers>[number], "code"> & { code: EndingCode };
const endingBlocker = (pull: ObjectValue, signals: Signal[]): EndingBlocker | undefined => {
	const blocker = pickBlockers(pull, { signals }).find(({ code }) =>
		["signal", "afk_unsure", "changes_requested", "maintainer_wait", "caused_by"].includes(code),
	);
	return blocker as EndingBlocker | undefined;
};

export const pickEnds = (pull: ObjectValue, signals: Signal[]): boolean => endingBlocker(pull, signals) !== undefined;

/** Cached clean signal check for one deep queued PR in GitHub's merge queue. */
interface CleanSignalEntry {
	head: string;
	updatedAt: string;
	carried: string;
	checks: string;
	rules: string;
	checkedAt: number;
}

type SignalCache = Map<number, CleanSignalEntry>;

/** Revalidate clean cached signal entries periodically even when `updatedAt` and rules are unchanged. */
export const SIGNAL_CACHE_TTL = 15 * 60_000;

/** Deterministic SHA-256 digest of a base branch's active rules, for signal cache invalidation. */
function rulesDigest(rules: ObjectValue[]): string {
	return createHash("sha256").update(JSON.stringify(rules)).digest("hex");
}

const carriedKey = (carried: Carried | undefined) =>
	carried ? JSON.stringify({ picked: carried.picked, heads: carried.heads }) : "";

/** The head's check counts by state, which change when a check arrives, as `updatedAt` does not. */
const checksKey = (pull: ObjectValue) => JSON.stringify(pull.commits);

/**
 * Read signals for picked PRs in GitHub's merge queue, reusing clean cached results only for deep `QUEUED` PRs where
 * `cacheable(pull)` holds and the PR's head, `updatedAt`, checks, carried heads, and base rules are unchanged within
 * {@link SIGNAL_CACHE_TTL}. Active/front PRs always bypass the cache and clear any stale entry.
 */
async function readCachedSignals(
	github: GitHub,
	repository: Repository,
	pulls: ObjectValue[],
	carried: ReadonlyMap<number, Carried>,
	cache: SignalCache | undefined,
	rules: string | undefined,
	now: number,
	cacheable: (pull: ObjectValue) => boolean,
): Promise<Map<number, { head: string; signals: Signal[] }>> {
	const picked = new Set(pulls.map((pull) => Number(pull.number)));
	if (cache) for (const number of cache.keys()) if (!picked.has(number)) cache.delete(number);
	const uncached: ObjectValue[] = [];
	const result = new Map<number, { head: string; signals: Signal[] }>();
	for (const pull of pulls) {
		github.deps.signal?.throwIfAborted();
		const number = Number(pull.number);
		const head = string(pull.headRefOid);
		const mayCache = cacheable(pull);
		const updatedAt = typeof pull.updatedAt === "string" ? pull.updatedAt : undefined;
		const entry = mayCache && cache && rules !== undefined && updatedAt !== undefined ? cache.get(number) : undefined;
		if (
			entry &&
			entry.head === head &&
			entry.updatedAt === updatedAt &&
			entry.carried === carriedKey(carried.get(number)) &&
			entry.checks === checksKey(pull) &&
			entry.rules === rules &&
			now - entry.checkedAt >= 0 &&
			now - entry.checkedAt < SIGNAL_CACHE_TTL
		) {
			result.set(number, { head, signals: [] });
		} else {
			if (!mayCache) cache?.delete(number);
			uncached.push(pull);
		}
	}
	if (uncached.length === 0) return result;
	const uncachedCarried = new Map<number, Carried>();
	for (const pull of uncached) {
		const number = Number(pull.number);
		const carry = carried.get(number);
		if (carry) uncachedCarried.set(number, carry);
	}
	const read = await readSignals(
		github,
		repository,
		uncached.map((pull) => Number(pull.number)),
		uncachedCarried,
	);
	for (const pull of uncached) {
		const number = Number(pull.number);
		const head = string(pull.headRefOid);
		const found = read.get(number);
		if (found) result.set(number, found);
		if (!cache || rules === undefined) continue;
		const updatedAt = typeof pull.updatedAt === "string" ? pull.updatedAt : undefined;
		if (
			cacheable(pull) &&
			updatedAt !== undefined &&
			found !== undefined &&
			found.head === head &&
			found.signals.length === 0
		) {
			cache.set(number, {
				head,
				updatedAt,
				carried: carriedKey(carried.get(number)),
				checks: checksKey(pull),
				rules,
				checkedAt: now,
			});
		} else {
			cache.delete(number);
		}
	}
	return result;
}

/** Process-local daemon cache across watcher passes: resolved App login and clean signal checks for deep queued PRs. */
interface WatchCache {
	app?: string;
	signals?: SignalCache;
}

/**
 * Picked PRs at the active front of GitHub's merge queue whose signals must always be read fresh: armed PRs not yet
 * queued, entries no longer merely `QUEUED` (e.g. `AWAITING_CHECKS`, `MERGEABLE`, `LOCKED`), and the oldest `QUEUED`
 * entry next in line.
 */
function frontPicked(picked: ObjectValue[]): Set<number> {
	const front = new Set<number>();
	let next: { number: number; enqueuedAt: string } | undefined;
	for (const pull of picked) {
		const number = Number(pull.number);
		if (pull.mergeQueueEntry == null) {
			front.add(number);
			continue;
		}
		const entry = object(pull.mergeQueueEntry);
		if (entry.state !== "QUEUED") {
			front.add(number);
			continue;
		}
		const enqueuedAt = typeof entry.enqueuedAt === "string" ? entry.enqueuedAt : "";
		if (
			next === undefined ||
			enqueuedAt.localeCompare(next.enqueuedAt) < 0 ||
			(enqueuedAt === next.enqueuedAt && number < next.number)
		)
			next = { number, enqueuedAt };
	}
	if (next !== undefined) front.add(next.number);
	return front;
}

/**
 * Take each queued or armed PR whose head draws a signal, an unanswered finding from an online reviewer the base
 * requires or a newer maintainer decision, or whose description holds an unsettled `AFK (unsure)` decision, out of the
 * merge queue and disarm its auto-merge, so neither it nor {@link enqueueArmed} lands it, and say why on it once per
 * pick and head. Nothing waits for a reviewer: a signal that
 * arrives before the merge ends the pick until a writer fixes or answers it and picks the PR again. A pull is read
 * again just before, so a head pushed since is left for the next pass.
 */
async function dequeueSignaled(
	github: GitHub,
	repository: Repository,
	base: string,
	pulls: ObjectValue[],
	progress: Progress,
	saveProgress: () => void,
	state: string,
	now: () => number,
	cache?: WatchCache,
	rules?: string,
): Promise<string[]> {
	const picked = pulls.filter((pull) => pull.mergeQueueEntry != null || pull.autoMergeRequest != null);
	const output: string[] = [];
	const front = frontPicked(picked);
	const read = await readCachedSignals(
		github,
		repository,
		picked,
		carriedOf(state, picked),
		cache?.signals,
		rules,
		now(),
		(pull) => !front.has(Number(pull.number)),
	);
	for (const pull of picked) {
		github.deps.signal?.throwIfAborted();
		const number = Number(pull.number);
		const head = string(pull.headRefOid);
		const found = read.get(number);
		const signals = found !== undefined && found.head === head ? found.signals : [];
		if (!pickEnds(pull, signals)) continue;
		const now = await readPull(github, string(pull.id));
		if (now.state !== "OPEN" || string(now.baseRefName) !== base || string(now.headRefOid) !== head) continue;
		// A description settled since the list was read no longer holds it.
		if (!pickEnds(now, signals)) continue;
		const pick = pickedAt(now);
		if (pick === null) continue;
		const blocker = endingBlocker(now, signals)!;
		const why =
			blocker.code === "signal"
				? `its head ${head} is held by ${describe(signals)}. Push a fix, or answer each by a thread reply or a comment linking its review or decision, then land it again.`
				: blocker.code === "afk_unsure"
					? "its `## Decisions` holds an unsettled `AFK (unsure)` decision. Settle it with /quest-back, then land it again."
					: (blocker.detail ?? `its pick is blocked by ${blocker.code}. Fix it, then land it again.`);
		// The ejection ends a paused pick, which any enqueue would otherwise continue; ended before GitHub is
		// asked, so a crash after it cannot keep the pick.
		const own = requeuedHeads(state, number);
		if (own?.paused) endPick(state, number, own.pick);
		// Out of the queue, no later pass reads the PR, so its comment is kept from before the mutations, which a lost
		// response or a crash may apply unseen, until GitHub takes it or it no longer holds.
		progress.unsaid ??= {};
		progress.unsaid[number] = {
			id: string(pull.id),
			pick,
			head,
			text: `quest land watch: ended this pull request's pick, ${[now.mergeQueueEntry != null ? "taking it out of the queue" : "", now.autoMergeRequest != null ? "disarming its auto-merge" : ""].filter(Boolean).join(" and ")}, since ${why}`,
			reason: blocker.code === "signal" ? "unanswered_signal" : blocker.code,
			failures: 0,
		};
		saveProgress();
		// GitHub may disarm auto-merge with the dequeue, so the disarm reads the PR again first. Either one taken
		// ends the pick and is said; when GitHub or a person moved first and neither was taken, nothing is said.
		let taken = false;
		try {
			if (now.mergeQueueEntry != null) {
				await github.graphql(WRITE.dequeuePullRequest, { id: pull.id });
				taken = true;
			}
			// Only the request this pass read is disarmed: a writer's push or new arming since is a newer pick.
			const was = now.autoMergeRequest == null ? null : string(object(now.autoMergeRequest).enabledAt);
			const after = taken ? await readPull(github, string(pull.id)) : now;
			const armed =
				string(after.headRefOid) === head && after.autoMergeRequest != null
					? string(object(after.autoMergeRequest).enabledAt)
					: null;
			if (armed !== null && armed === was) {
				await github.graphql(
					"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
					{ id: pull.id },
				);
				taken = true;
			}
		} catch (error) {
			if (!(error instanceof GitHubGraphQLError)) throw error;
			const fresh = await readPull(github, string(pull.id));
			const ended =
				fresh.state !== "OPEN" ||
				string(fresh.headRefOid) !== head ||
				(fresh.mergeQueueEntry == null && fresh.autoMergeRequest == null);
			if (!ended) throw error;
			// GitHub refused each mutation it was sent, so whoever ended the pick, it was not the watcher.
			if (!taken) {
				delete progress.unsaid[number];
				saveProgress();
				continue;
			}
		}
		const label =
			blocker.code === "signal"
				? `${signals.length} signals`
				: blocker.code === "afk_unsure"
					? "afk-unsure"
					: blocker.code;
		output.push(`${now.mergeQueueEntry != null ? "dequeued" : "disarmed"} ${number} ${head} ${label}`);
	}
	output.push(...(await sayUnsaid(github, repository, progress, saveProgress, now)));
	return output;
}

/**
 * Post each kept signal comment whose pick has ended with its PR open on the same head. One still in the queue on
 * that pick waits for its dequeue; a closed, merged, pushed, or picked-again PR, or one GitHub refused the comment
 * {@link COLLECTION_ATTEMPTS} times (spaced at least {@link IDLE_DELAY} apart), drops it.
 */
async function sayUnsaid(
	github: GitHub,
	repository: Repository,
	progress: Progress,
	saveProgress: () => void,
	now: () => number,
): Promise<string[]> {
	const name = `${repository.owner}/${repository.repo}`;
	const output: string[] = [];
	for (const [key, entry] of Object.entries(progress.unsaid ?? {})) {
		github.deps.signal?.throwIfAborted();
		const current = now();
		if (entry.failedAt !== undefined && current - entry.failedAt >= 0 && current - entry.failedAt < IDLE_DELAY)
			continue;
		const number = Number(key);
		const drop = () => {
			delete progress.unsaid![number];
			saveProgress();
		};
		const pull = await readPull(github, entry.id);
		const pick = pickedAt(pull);
		const decision = unsaidProgress(
			pull.state === "OPEN",
			string(pull.headRefOid) === entry.head,
			pick !== null,
			pick === entry.pick,
			entry.failures,
			COLLECTION_ATTEMPTS,
		);
		if (decision === "drop") {
			drop();
			continue;
		}
		if (decision === "wait") continue;
		try {
			await post(
				github,
				{ repository: name },
				{ number, enabledAt: entry.pick },
				entry.text,
				`signaled ${entry.head}`,
				"quest land watch",
				entry.reason,
			);
		} catch (error) {
			github.deps.signal?.throwIfAborted();
			const reason = error instanceof Error ? error.message : String(error);
			if (!transient(error)) entry.failures++;
			if (entry.failures >= COLLECTION_ATTEMPTS) {
				output.push(`set aside the signal comment on ${number} after ${COLLECTION_ATTEMPTS} refusals: ${reason}`);
				drop();
			} else {
				entry.failedAt = now();
				output.push(`unsaid ${number} ${entry.head}: ${reason}`);
				saveProgress();
			}
			continue;
		}
		drop();
	}
	return output;
}

/** Every page of an Actions listing, whose rows are the response's `field`. */
export async function listed(github: GitHub, path: string, field: string): Promise<ObjectValue[]> {
	const rows: ObjectValue[] = [];
	for (let next: string | undefined = path; next; ) {
		const response = await github.request(next);
		rows.push(...array(object(await response.json())[field]));
		next = link(response, "next");
	}
	return rows;
}

/**
 * The failing jobs of the PR's last `merge_group` build before `at`, and their logs. At build
 * concurrency 1 a merge group holds only this PR on the base, so its failure is the PR's own. The
 * group's branch, `gh-readonly-queue/<base>/pr-<number>-<base sha>`, names the base it was built on.
 */
async function failedBuild(
	github: GitHub,
	repository: string,
	base: string,
	number: number,
	from: string,
	at: string,
	timedOut: boolean,
): Promise<{ jobs: (FailedJob & { log: string })[]; base?: string }> {
	const prefix = `gh-readonly-queue/${base}/pr-${number}-`;
	const created = encodeURIComponent(`${from}..${at}`);
	const runs = (
		await listed(
			github,
			`/repos/${repository}/actions/runs?event=merge_group&created=${created}&per_page=100`,
			"workflow_runs",
		)
	).filter((run) => string(run.head_branch).startsWith(prefix) && string(run.created_at) <= at);
	runs.sort((a, b) => string(a.created_at).localeCompare(string(b.created_at)));
	const last = runs.at(-1);
	if (!last) return { jobs: [] };
	const group = string(last.head_branch);
	const jobs = await failingJobs(
		github,
		repository,
		runs.filter((item) => item.head_sha === last.head_sha),
		timedOut,
	);
	return { jobs, base: group.slice(prefix.length) };
}

/**
 * The failing jobs of `runs`, and with `timedOut` those still running, each with its log. A cancelled
 * job counts only when none failed: GitHub cancels a job past its time limit, which fails the build with
 * no `failure`, while a failure's fail-fast siblings are cancelled in its wake.
 */
export async function failingJobs(
	github: GitHub,
	repository: string,
	runs: ObjectValue[],
	timedOut: boolean,
): Promise<(FailedJob & { log: string })[]> {
	const failed: { run: ObjectValue; job: ObjectValue }[] = [];
	const cancelled: { run: ObjectValue; job: ObjectValue }[] = [];
	for (const run of runs) {
		github.deps.signal?.throwIfAborted();
		const path = `/repos/${repository}/actions/runs/${Number(run.id)}/jobs?filter=latest&per_page=100`;
		const listedJobs = await listed(github, path, "jobs");
		// The queue's final status only repeats a failed gate. Classify the cause once, in the job that ran it.
		const gateFailed = listedJobs.some(
			(job) =>
				(job.name === "Queue build / Select" ||
					job.name === "Queue build / Linux" ||
					String(job.name).startsWith("Queue build / Windows / ")) &&
				typeof job.conclusion === "string" &&
				job.conclusion !== "success" &&
				job.conclusion !== "skipped",
		);
		for (const job of listedJobs) {
			if (
				gateFailed &&
				job.name === "Queue build / Build" &&
				array(job.steps ?? []).some(
					(step) => step.name === "Require every selected gate" && step.conclusion === "failure",
				)
			)
				continue;
			const conclusion = typeof job.conclusion === "string" ? job.conclusion : null;
			if (
				(conclusion !== null && FAILED.includes(conclusion)) ||
				(timedOut && conclusion === null && job.status !== "completed")
			)
				failed.push({ run, job });
			else if (conclusion === "cancelled") cancelled.push({ run, job });
		}
	}
	const jobs: (FailedJob & { log: string })[] = [];
	for (const { run, job } of failed.length > 0 ? failed : cancelled) {
		const conclusion = typeof job.conclusion === "string" ? job.conclusion : null;
		const steps = array(job.steps ?? []);
		const failures = steps.filter((item) => typeof item.conclusion === "string" && FAILED.includes(item.conclusion));
		const [failing] = failures;
		const stopped = steps.find((item) => item.conclusion === "cancelled");
		const step = failing ?? stopped;
		const log =
			conclusion === null && job.status !== "completed" ? "" : await jobLog(github, repository, Number(job.id));
		const failingLog = failingStepLog({ failures: failures.length, log }).log;
		const units = failedUnits(failingLog);
		const telemetryUnits = queueFailureUnits(failingLog);
		jobs.push({
			workflow: string(run.name),
			...(typeof run.workflow_id === "number" ? { workflowId: run.workflow_id } : {}),
			name: string(job.name),
			url: string(job.html_url),
			conclusion: conclusion ?? string(job.status),
			...(step ? { step: string(step.name) } : {}),
			...(failures.length ? { failures: failures.length } : {}),
			...(conclusion === "failure" && stopped && !failing ? { cutOff: true as const } : {}),
			...(units.length ? { units } : {}),
			...(telemetryUnits.length ? { telemetryUnits } : {}),
			log,
		});
	}
	return jobs;
}

/** Why the queue dropped the PR, as the comment's first sentence ends; `build` names the queue's build. */
export function because(reason: string, actor: string, base: string, build = "`merge_group`"): string {
	switch (reason) {
		case "failed_checks":
			return `its ${build} build failed`;
		case "checks_timed_out":
			return `its ${build} checks timed out`;
		case "merge_conflict":
			return `it conflicts with ${quoted(base)}`;
		case "manual":
			return `${quoted(actor)} removed it`;
		default:
			return `of ${quoted(reason)}`;
	}
}

const jobTitle = (job: FailedJob) =>
	`== ${job.workflow} / ${job.name}: ${job.conclusion}${job.step ? ` at step ${job.step}` : ""} (${job.url}) ==`;

/**
 * Write a removal's full log, `removal-<number>-<at>.log` in `state`: `summary`, then each failing job's
 * log, which the watcher reads. Returns its path.
 */
export function removalLog(
	state: string,
	number: number,
	at: string,
	summary: string,
	jobs: (FailedJob & { log: string })[],
): string {
	const path = join(state, `removal-${number}-${at.replace(/[^0-9TZ]/g, "")}.log`);
	const sections = jobs.map((job) => `\n${jobTitle(job)}\n${job.log}`);
	writeFileSync(path, [summary, ...sections, ""].join("\n"), { mode: 0o600 });
	return path;
}

/** Each failing job's block for a removal's comment, its failing step's log tail sharing the excerpt's room with the others. */
export function jobBlocks(jobs: (FailedJob & { log: string })[]): string[] {
	const share = Math.floor(EXCERPT / Math.max(1, jobs.length));
	return jobs.map(
		(job) =>
			`\n\n${quoted(`${job.workflow} / ${job.name}`)} ([job](${job.url})) ${job.conclusion}${job.step ? ` at step ${quoted(job.step)}` : ""}${job.log ? `:\n\n<pre>${excerpt(failingStepLog(job).log.trimEnd(), share)}</pre>` : "."}`,
	);
}

/** What happens to the dropped pick. */
export const AFTER: Record<Verdict, (current: string) => string> = {
	fix: () =>
		"\n\nThe watcher checks for a deterministic repair or a transient infrastructure failure. Otherwise the author must resolve the failure and request another merge.",
	pushed: (current) =>
		`\n\nIts head has moved to ${current} since, and a push ends the pick: the watcher leaves this pull request alone until a maintainer enqueues it again.`,
	removed: () =>
		"\n\nA person's removal ends the pick: the watcher leaves this pull request alone until a maintainer enqueues it again.",
	held: () => `\n\n${HELD}`,
	unrecognized: () =>
		"\n\nThe watcher does not recognize this reason, so it leaves this pull request alone until a maintainer enqueues it again.",
	unknown: () =>
		"\n\nThe watcher cannot tell which head entered the queue, since GitHub has not listed the head branch's pushes or the watcher cannot read them, so it leaves this pull request alone until a maintainer enqueues it again.",
};

/**
 * How long a removal whose enqueued head the push activity cannot tell yet waits for GitHub to list
 * it (14 s to 6 min observed) before it ends the pick. It stays within `SETTLE`, so every pass until
 * then reads the removal again.
 */
const UNLISTED = SETTLE - 2 * 60_000;

/**
 * Handle one removal: classify it, fetch a failed build's logs, comment on the PR once (a retry
 * finds the marker and posts nothing), and record it for the watcher. A merge, and the App's own
 * removal, need neither. Returns what it did.
 */
async function handle(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	app: string,
	pull: ObjectValue,
	event: ObjectValue,
	note: (text: string) => void,
	now: number,
	failed?: DropFailures,
): Promise<string | undefined | null> {
	const reason = string(event.reason).toLowerCase();
	const actor = login(event.actor);
	if (reason === "merged" || account(actor) === app) return undefined;
	const number = Number(pull.number);
	const current = string(pull.headRefOid);
	const at = string(event.createdAt);
	const own = requeuedHeads(state, number);
	// The dropped head is the PR's head when it entered the queue: the removal's `beforeCommit` is the
	// merge group's own commit, never the PR's head. The enqueue time does not depend on the head.
	const first = await pickOf(github, string(pull.id), event, current, app, own);
	const enqueued = first.queued ?? first.pick.at;
	const known = await headBefore(github, pull, Date.parse(enqueued), `the head ${number} was enqueued at`, note);
	// An unknown head never authorizes the watcher: wait for GitHub to list the push, then end the pick.
	if (unlistedProgress(known !== null, github.serverNow() - Date.parse(at), UNLISTED) === "wait") return null;
	const head = known ?? current;
	// A hold recorded for this removal, as before a crash, ends the pick even once it clears.
	const prior = readRemoval(state, number);
	const held = (prior?.event === string(event.id) && prior.verdict === "held") || isHeld(pull);
	const { pick, queued } = head === current ? first : await pickOf(github, string(pull.id), event, head, app, own);
	const verdict: Verdict =
		known === null
			? "unknown"
			: head !== current
				? "pushed"
				: reason === "manual"
					? "removed"
					: !FIXABLE.includes(reason)
						? "unrecognized"
						: held
							? "held"
							: "fix";
	const build =
		reason === "failed_checks" || reason === "checks_timed_out"
			? await failedBuild(
					github,
					repository,
					base.ref,
					number,
					queued ?? new Date(Date.parse(at) - LOOKBACK).toISOString(),
					at,
					reason === "checks_timed_out",
				)
			: { jobs: [] };
	failed?.(string(event.id), build.jobs);
	const built = /^[0-9a-f]{40}$/.test(build.base ?? "") ? build.base! : base.sha;

	const log = removalLog(
		state,
		number,
		at,
		`The merge queue removed ${string(pull.url)} at ${head} for ${reason} (${actor || "unknown"}), on ${base.ref} at ${built}.`,
		build.jobs,
	);
	const blocks = jobBlocks(build.jobs);
	const runner = verdict === "fix" ? runnerFailure(build.jobs) : undefined;
	const transient = verdict === "fix" ? transientInfraFailure(build.jobs) : undefined;
	const missing =
		build.jobs.length === 0 && reason !== "merge_conflict" && FIXABLE.includes(reason)
			? `\n\nThe watcher found no failing \`merge_group\` job for it before ${at}.`
			: "";
	const autoMerge = pull.autoMergeRequest === null ? null : object(pull.autoMergeRequest);
	const commitBody = autoMerge?.commitBody;
	const [owner, repo] = repository.split("/");
	const entry: Entry = {
		id: string(pull.id),
		number,
		url: string(pull.url),
		title: string(pull.title),
		enabledAt: pick.at,
		head,
		approved: head,
		manualPicker:
			typeof commitBody === "string" && pinned(commitBody) === head && manualPicked(commitBody)
				? await manualPicker(github, { owner: owner!, repo: repo! }, autoMerge?.enabledBy)
				: undefined,
		repository: pull.headRepository == null ? null : string(object(pull.headRepository).nameWithOwner),
		branch: string(pull.headRefName),
		maintainerCanModify: pull.maintainerCanModify === true,
	};
	const removal: Removal = {
		event: string(event.id),
		at,
		number,
		reason,
		actor,
		head,
		current,
		pick,
		verdict,
		jobs: build.jobs.map(({ log: _, ...job }) => job),
		log,
		...(runner ? { runner } : {}),
		...(transient ? { transient } : {}),
		...(verdict === "fix"
			? {
					failure: {
						plan: { repository, base: { ref: base.ref, sha: built }, queue: [entry], eject: [] },
						reason: reason === "merge_conflict" ? "merge_conflict" : "failed_checks",
					} satisfies QueueFailure,
				}
			: {}),
	};
	// Recorded before its comment, so a hold ends the pick whatever becomes of the comment. A removal
	// GitHub showed late never replaces the record of a newer one.
	const latest = (prior?.at ?? "") <= at;
	if (latest) {
		save(removalPath(state, number), removal);
		// Any other verdict ends the pick: its retry history goes, so a later enqueue starts afresh.
		if (verdict !== "fix") endPick(state, number, pick.at);
	}
	removal.notice = {
		text: `quest land watch: the merge queue removed this pull request at ${head} because ${because(reason, actor, base.ref)} (\`${reason.replace(/[^a-z_]/g, "")}\`).${AFTER[verdict](current)}${missing}`,
		blocks,
	};
	await announceDrop(github, repository, latest ? state : undefined, removal, now, note);
	return `removed ${number} ${reason} ${verdict}`;
}

/**
 * One pass over the base's open PRs: handle each removal from the merge queue since the last pass,
 * oldest first, and remember each one handled, so a restart neither misses nor repeats one. The
 * first pass starts `SETTLE` before it. A PR closed before a pass reads its removal is not read.
 * Then it ends the requests Dependabot's pushes left stale, when the base opts in, and enqueues each armed pick GitHub
 * left out of the queue. Finally process pending drops.
 */
export async function watchPass(
	repository: Repository,
	options: Pick<WatchOptions, "base" | "state">,
	deps: GitHubDependencies,
	recovery?: Recovery,
	observe?: ReturnType<typeof observeQueue>,
	cache?: WatchCache,
	rules?: string,
): Promise<string[]> {
	const github = new GitHub(deps);
	const name = `${repository.owner}/${repository.repo}`;
	const path = join(options.state, "watch.json");
	const before = deps.now();
	const saved = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Progress) : undefined;
	const ref = options.base ?? (await defaultBranch(github, repository));
	// A first pass always asks, since GitHub's answer also tells its time, which the removals are read by.
	const app =
		(saved && cache?.app) ??
		account(string(object((await github.graphql("query { viewer { login } }", {})).viewer).login));
	if (cache) cache.app = app;
	const progress = saved ?? { since: new Date(github.serverNow(before)).toISOString(), handled: {} };
	// An interrupted first pass must replay this window even after a long outage.
	if (!saved) save(path, progress);
	const since = new Date(Date.parse(progress.since) - SETTLE).toISOString();

	const pulls: ObjectValue[] = [];
	let sha: string | undefined;
	for (let after: string | null = null; ; ) {
		const data = object(
			(
				await github.graphql(OPEN, {
					owner: repository.owner,
					name: repository.repo,
					base: ref,
					qualified: `refs/heads/${ref}`,
					since,
					after,
				})
			).repository,
		);
		if (data.ref == null) throw new Error(`${name} has no branch ${ref}`);
		sha ??= string(object(object(data.ref).target).oid);
		const page = object(data.pullRequests);
		pulls.push(...array(page.nodes));
		if (object(page.pageInfo).hasNextPage !== true) break;
		after = string(object(page.pageInfo).endCursor);
	}

	github.deps.signal?.throwIfAborted();
	const started = new Date(github.serverNow(before)).toISOString();
	// The queue observer keeps a synchronous snapshot API for the daemon, so hydrate every timeline page before it
	// compares candidates.
	if (observe)
		for (const pull of pulls) {
			if (pull.removals == null || object(object(pull.removals).pageInfo).hasNextPage !== true) continue;
			const nodes = await removalsOf(github, pull, since);
			pull.removals = { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
		}
	const failed = observe?.(pulls, github);
	const output: string[] = [];
	const open = new Set<number>(pulls.map((pull) => Number(pull.number)));
	// Remembered while open, since a merged PR leaves the list this pass reads. Anyone can write these descriptions, so
	// none is parsed here, where a hostile one would fail every pass.
	const superseding = pulls
		.filter((pull) => typeof pull.body === "string" && /supersedes/i.test(pull.body))
		.map((pull) => Number(pull.number));
	const gone = (progress.superseding ?? []).filter((number) => !open.has(number));
	progress.superseding = [...superseding, ...gone];
	if (superseding.length > 0) save(path, progress);
	for (const pull of pulls) {
		github.deps.signal?.throwIfAborted();
		const number = Number(pull.number);
		for (const event of await removalsOf(github, pull, since)) {
			github.deps.signal?.throwIfAborted();
			const at = string(event.createdAt);
			const id = string(event.id);
			progress.handled[number] ??= {};
			const handled = progress.handled[number]!;
			if (id in handled) continue;
			const line = await handle(
				github,
				name,
				{ ref, sha: sha! },
				options.state,
				app,
				pull,
				event,
				(text) => output.push(text),
				deps.now(),
				failed,
			);
			// Not handled yet: a later pass within SETTLE reads it again.
			if (line === null) continue;
			if (line) output.push(line);
			handled[id] = at;
			save(path, progress);
		}
	}
	github.deps.signal?.throwIfAborted();
	output.push(
		...(await dequeueSignaled(
			github,
			repository,
			ref,
			pulls,
			progress,
			() => save(path, progress),
			options.state,
			() => deps.now(),
			cache,
			rules,
		)),
	);
	github.deps.signal?.throwIfAborted();
	if (recovery?.dependabot) output.push(...(await recovery.dependabot.pass(deps)));
	github.deps.signal?.throwIfAborted();
	output.push(
		...(await enqueueArmed(github, repository, ref, pulls, progress, options.state, (text) => output.push(text))),
	);
	// The next pass reads from SETTLE before this one's start; nothing older can come back.
	const kept = new Date(Date.parse(started) - SETTLE).toISOString();
	for (const [number, handled] of Object.entries(progress.handled)) {
		for (const [id, at] of Object.entries(handled)) if (at < kept) delete handled[id];
		if (!open.has(Number(number)) || Object.keys(handled).length === 0) delete progress.handled[Number(number)];
	}
	progress.since = started;
	save(path, progress);
	if (recovery)
		for (const number of gone) {
			github.deps.signal?.throwIfAborted();
			const landed: Superseding = { number, failed: progress.unclosed?.[number] };
			const { lines, pending } = await closeSuperseded(github, repository, recovery, landed, deps.now());
			output.push(...lines);
			if (!pending) {
				progress.superseding = progress.superseding.filter((other) => other !== number);
				delete progress.unclosed?.[number];
			} else if (landed.failed) progress.unclosed = { ...progress.unclosed, [number]: landed.failed };
			save(path, progress);
		}
	if (recovery)
		output.push(
			...(await advanceRemovals(name, { ref, sha: sha! }, options.state, recovery, deps, { kind: "github" })),
		);
	return output;
}

/** Adds the failing jobs read for removal `event` to the drop reported for it, if one was. */
type DropFailures = (event: string, jobs: FailedJob[]) => void;

/**
 * Compare GitHub queue snapshots, resolving a disappeared candidate before calling it landed. A removal in the timeline
 * drops its candidate first, so one requeued between two polls still reports its drop and reason. A drop is reported
 * before its logs are read, so each poll returns how to add their failures, for drops of earlier polls too.
 */
export function observeQueue(report: QueueReporter, warn: (line: string) => void, stop?: AbortSignal) {
	const active = new Map<number, { id: string; head: string; enqueued: number }>();
	const removed = new Map<number, Set<string>>();
	const drops = new Map<string, { number: number; add: NonNullable<ReturnType<QueueReporter>> }>();
	const failed: DropFailures = (event, jobs) => {
		void drops.get(event)?.add(jobs);
		drops.delete(event);
	};
	return (pulls: ObjectValue[], github: GitHub): DropFailures => {
		const picks: Parameters<QueueReporter["snapshot"]>[0] = [];
		const current = new Set<number>();
		const open = new Set<number>();
		for (const pull of pulls) {
			stop?.throwIfAborted();
			const number = Number(pull.number);
			open.add(number);
			const seen = removed.get(number) ?? new Set<string>();
			removed.set(number, seen);
			const removals = pull.removals ? object(pull.removals).nodes : undefined;
			for (const event of Array.isArray(removals) ? removals : []) {
				const { id, reason, createdAt } = object(event);
				if (typeof id !== "string" || seen.has(id)) continue;
				seen.add(id);
				const previous = active.get(number);
				// GitHub can show a removal late, so only one since the observed entry was enqueued drops its head; a
				// merge leaves the queue as a landing, which the entry's disappearance resolves.
				if (!previous || typeof reason !== "string" || reason.toLowerCase() === "merged") continue;
				if (typeof createdAt !== "string" || Date.parse(createdAt) < previous.enqueued) continue;
				active.delete(number);
				const add = report(number, previous.head, "dropped", { reason });
				if (add) drops.set(id, { number, add });
			}
			if (!pull.mergeQueueEntry) continue;
			const head = string(pull.headRefOid);
			current.add(number);
			const previous = active.get(number);
			if (previous && previous.head !== head) report(number, previous.head, "dropped", { reason: "Head changed" });
			const entry = object(pull.mergeQueueEntry);
			active.set(number, { id: string(pull.id), head, enqueued: Date.parse(string(entry.enqueuedAt)) });
			const state = entry.state;
			const testing = state === "AWAITING_CHECKS" || state === "MERGEABLE";
			report(number, head, testing ? "testing" : "queued");
			picks.push({ number, enqueuedAt: string(entry.enqueuedAt), testing });
		}
		report.snapshot(picks);
		for (const number of removed.keys()) if (!open.has(number)) removed.delete(number);
		for (const [event, { number }] of drops) if (!open.has(number)) drops.delete(event);
		for (const [number, { id, head }] of active) {
			stop?.throwIfAborted();
			if (current.has(number)) continue;
			active.delete(number);
			void readPull(github, id)
				.then((pull) => {
					if (active.has(number)) return;
					report(number, head, pull.state === "MERGED" && pull.headRefOid === head ? "landed" : "dropped");
				})
				.catch((error: unknown) => {
					if (stop?.aborted && interrupted(error)) return;
					warn(`quest land: reading queue outcome failed: ${String(error)}`);
				});
		}
		return failed;
	};
}

/**
 * The digest of `base`'s rules, and whether it lands through the watcher's own queue, having no `merge_queue` rule.
 * Rules GitHub does not answer with fail the pass, which then does nothing.
 */
export async function branchRulesSnapshot(
	github: GitHub,
	repository: Repository,
	base: string,
): Promise<{ isOwn: boolean; rules: string }> {
	const path = `/repos/${repository.owner}/${repository.repo}/rules/branches/${encodeURIComponent(base)}?per_page=100`;
	const rules = await github.all(path);
	return {
		isOwn: !rules.some((rule) => rule.type === "merge_queue"),
		rules: rulesDigest(rules),
	};
}

type Permissions = Record<string, "read" | "write">;

/** Token grants for a single repository. Workflow writes are minted separately for pushes that need them. */
export function watchPermissions(own = false): {
	api: Permissions;
	push: Permissions;
	pushWorkflows: Permissions;
	read: Permissions;
} {
	const push: Permissions = { contents: "write", pull_requests: "write" };
	if (own)
		return {
			api: {
				contents: "write",
				pull_requests: "write",
				actions: "write",
				checks: "write",
				statuses: "read",
				// A landing reads the issues each pick links as closing, to name them in its commit.
				issues: "read",
			},
			push,
			pushWorkflows: { ...push, workflows: "write" },
			read: { contents: "read" },
		};
	// Disarming a signaled PR's auto-merge needs contents: write, as arming it does; telling a required reviewer's
	// findings from an optional one's reads the head's checks and statuses.
	const api: Permissions = {
		contents: "write",
		pull_requests: "write",
		actions: "write",
		merge_queues: "write",
		checks: "read",
		statuses: "read",
	};

	return {
		api,
		push,
		pushWorkflows: { ...push, workflows: "write" },
		read: { contents: "read" },
	};
}

/** Inputs for {@link createWatchIteration}, which drives one daemon tick across own-queue and GitHub merge-queue modes. */
interface WatchIterationContext {
	repository: Repository;
	base: string;
	state: string;
	probe: GitHubDependencies;
	deps: GitHubDependencies;
	ownDeps: GitHubDependencies;
	queue: OwnQueue;
	maintenance?: Maintenance;

	observe?: ReturnType<typeof observeQueue>;

	warn: (text: string) => void;
}

/** Revalidate active candidate checks between full passes. */
export function createWatchIteration(ctx: WatchIterationContext): () => Promise<PassState> {
	let lastFullPassAt = -Infinity;
	let pendingBuild: ActiveBuild | undefined;
	const cache: WatchCache = { signals: new Map() };
	return async () => {
		const stop = ctx.queue.stop;
		stop?.throwIfAborted();
		const now = ctx.deps.now();
		const since = now - lastFullPassAt;
		if (
			pendingBuild &&
			since >= 0 &&
			since < IDLE_DELAY &&
			!(await activeBuildChanged(ctx.repository, ctx.queue, pendingBuild, ctx.ownDeps))
		)
			return "active";
		stop?.throwIfAborted();
		pendingBuild = undefined;
		pruneLogs(ctx.state, now, ctx.deps.warn);
		ctx.queue.alerts?.flush();
		const api = new GitHub(ctx.probe);
		const { isOwn, rules } = await branchRulesSnapshot(api, ctx.repository, ctx.base);
		stop?.throwIfAborted();
		let passState: PassState;
		if (isOwn) {
			const pass = await ownPass(ctx.repository, ctx.base, ctx.queue, ctx.ownDeps, cache);
			for (const line of pass.lines) ctx.warn(line);
			pendingBuild = pass.activeBuild;
			passState = pass.state;
		} else {
			for (const line of await leaveOwnQueue(ctx.repository, ctx.base, ctx.queue, ctx.ownDeps)) ctx.warn(line);
			stop?.throwIfAborted();
			const lines = await watchPass(
				ctx.repository,
				{ base: ctx.base, state: ctx.state },
				ctx.deps,
				ctx.queue,
				ctx.observe,
				cache,
				rules,
			);
			for (const line of lines) ctx.warn(line);
			// GitHub's merge queue runs CI itself and has no zero-quota ETag probe; keep full GraphQL scans on the minute cadence.
			passState = "idle";
		}
		const open = async (number: number) => {
			const { owner, repo } = ctx.repository;
			const github = new GitHub(isOwn ? ctx.ownDeps : ctx.deps);
			const response = await github.request(`/repos/${owner}/${repo}/pulls/${number}`, { allow: [404] });
			return response.ok && object(await response.json()).state === "open";
		};
		stop?.throwIfAborted();
		await pruneRecords(ctx.state, now, open, ctx.deps.warn, stop);
		if (stop) ctx.maintenance?.start(ctx.queue.root, stop, ctx.warn);
		lastFullPassAt = ctx.deps.now();
		return passState;
	};
}

/** Wait concurrently, never deleting the working files of a generator still running at the deadline. */
export async function drain(
	{ running, alerts, state }: Pick<OwnQueue, "running" | "alerts" | "state">,
	shutdown: Shutdown,
	maintenance: Maintenance,
	warn: (line: string) => void,
): Promise<void> {
	let generator = running?.number;
	const pending = Promise.all([
		running?.done.then(() => {
			generator = undefined;
		}),
		maintenance.running,
		alerts?.settled(),
	]);
	await new Promise<void>((resolve, reject) => {
		const end = () => resolve();
		shutdown.deadline.addEventListener("abort", end, { once: true });
		pending.then(end, reject).finally(() => shutdown.deadline.removeEventListener("abort", end));
		if (shutdown.expired()) end();
	});
	if (!shutdown.expired()) reapTransient(state, () => shutdown.expired());
	if (shutdown.expired()) {
		const left = [
			...(alerts?.pending ?? []).map((key) => `alert ${key}`),
			...(maintenance.running ? ["gc"] : []),
			...(generator !== undefined ? [`generator for PR ${generator}`] : []),
			"transient files",
		];
		warn(`quest land: incomplete drain at shutdown deadline; next start will resume or reap: ${left.join(", ")}`);
	}
}

/**
 * Watch the queue of `repository`'s base until the first stop cancels active work. The next start resumes
 * from durable state. The base lands through GitHub's merge queue where
 * its rules have one, otherwise the watcher's own, each full pass deciding from the rules. GitHub's merge queue scans on the 60s
 * idle cadence; the watcher's own queue sleeps 0 ms on immediate follow-up work, adapts between 5-10s (backing off on
 * low quota) with conditional ETag check polls while a candidate build is active, and sleeps 60s when idle.
 */
export async function watch(
	root: string,
	repository: Repository,
	options: WatchOptions,
	warn: (text: string) => void,
	shutdown: Shutdown,
): Promise<void> {
	const { stop } = shutdown;
	const sleep = (milliseconds: number) => wait(milliseconds, undefined, { signal: stop });
	if (options.generator !== undefined) {
		options.generator = resolve(options.generator);
		accessSync(options.generator, constants.X_OK);
	}
	const target = options.alertUrl === undefined ? undefined : alertTarget(options.alertUrl, process.env);
	const now = { fetch, now: Date.now, signal: stop };
	const app = await landApp(options.appId, now);
	const mint = (wanted: Permissions) => installationToken(repository, app, wanted, stop);
	// The daemon outlasts a spent quota rather than exit, since nothing would restart its pass sooner.
	const quota = "wait" as const;
	const limits = new Map<string, RateLimit>();
	// Each mode's token is minted only once a pass needs it, and the mode is read with neither, so an
	// installation granted only one mode's permissions still runs it.
	const probe = apiDependencies(
		() => mint({ contents: "read" }),
		{ ...now, sleep, warn, quota, cache: memoryResponseCache() },
		limits,
	);
	const unlock = await startDaemon(root, repository, options, () => defaultBranch(new GitHub(probe), repository));
	const base = options.base!;
	try {
		recoverState(options.state, warn);
		reapTransient(options.state);
		const github = watchPermissions();
		const own = watchPermissions(true);
		const token = pushTokens((workflows) => mint(workflows ? own.pushWorkflows : own.push));
		const read = authenticatedRead(() => mint(own.read), now.now, stop);
		const trusted = privateRepository(options.state);
		const reaches = baseMergeReaches(trusted, async ({ owner, repo }, shas) => {
			const remote = baseRemote({ repository: `${owner}/${repo}` });
			await read(trusted, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ...shas]);
		});
		const deps = apiDependencies(
			() => mint(github.api),
			{ ...now, sleep, warn, quota, cache: memoryResponseCache(), baseMergeReaches: reaches },
			limits,
		);
		const ownDeps = apiDependencies(
			() => mint(own.api),
			{ ...now, sleep, warn, quota, cache: memoryResponseCache(), baseMergeReaches: reaches },
			limits,
		);
		const report = queueReporter(
			`${repository.owner}/${repository.repo}`,
			() => repositoryId(new GitHub(probe), repository),
			base,
			process.env,
			{ ...now, warn },
		);
		const observe = report && observeQueue(report, warn, stop);
		const check = landingCheck(trusted);
		const queue: OwnQueue = {
			report,
			root: trusted,
			generator: options.generator,
			state: options.state,
			method: options.method,
			batch: options.batchSize,
			timeout: options.timeout,
			refuseForks: options.refuseForks === true,
			...(options.candidateChecks?.length ? { candidateChecks: options.candidateChecks } : {}),
			...(target ? { alerts: new Alerts(target, options.state, { ...now, warn, signal: shutdown.deadline }) } : {}),
			...(options.dependabot
				? {
						dependabot: new Dependabot({
							repository,
							base,
							state: options.state,
							rules: options.dependabot,
							// The Git check needs only read permission, even when the queue can write.
							check: async (head) => check({ ...head, token: await mint(own.read), signal: stop }),
						}),
					}
				: {}),
			token,
			read,
			stop,
		};
		const maintenance = new Maintenance();
		await daemonLoop(
			createWatchIteration({
				repository,
				base,
				state: options.state,
				probe,
				deps,
				ownDeps,
				queue,
				maintenance,
				observe,
				warn,
			}),
			deps,
			() => stop.aborted,
			() => activePollDelay(limits.values(), deps.now()),
		);
		await drain(queue, shutdown, maintenance, warn);
	} finally {
		unlock();
	}
}
