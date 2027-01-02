// The watcher's own batch-and-bisect queue, for a base without GitHub's merge queue, such as a private repository
// on GitHub Team: squash up to `--batch-size` picks in pick order onto the base as one candidate, build it in the
// repository's queue workflow, fast-forward the base to it once it passes, and bisect a failed candidate in halves
// until one pick fails alone.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contains } from "@kixel-ai/quest-cli/pr/land";
import type { GitResult } from "@kixel-ai/quest-cli/sys/git";
import { holds, isQuest, permanent } from "@kixel-ai/quest-core/doc";
import { emptiedEpics, type Source } from "@kixel-ai/quest-core/edit";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { BACK_SYNC, PROMOTION } from "@kixel-ai/quest-core/manifest-parse";
import { fileBlockers } from "@kixel-ai/quest-core/pr-policy";
import { requiresPreview, WorkflowParseError } from "@kixel-ai/quest-core/promotion";
import { ACTIONS_APP, appOf, formatCheckSpec } from "@kixel-ai/quest-github/checks";
import { landedComment } from "@kixel-ai/quest-github/claims";
import {
	array,
	GitHub,
	type GitHubDependencies,
	GitHubHttpError,
	link,
	type ObjectValue,
	object,
	type RequiredCheck,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { LAND_CHECK, QUEUE_CHECK, type Reason } from "@kixel-ai/quest-github/land";
import { latestRelease } from "@kixel-ai/quest-github/releases";
import { readSignals } from "@kixel-ai/quest-github/signals";
import type { QueueEvent, QueueFailure } from "@kixel-ai/quest-protocol/queue";
import {
	ACTIVITY_GRACE_MS,
	BOT,
	baseRemote,
	carriedFrom,
	causedByRefusal,
	described,
	type Ejection,
	type Entry,
	ejection,
	failedReview,
	isHeld,
	type LandMethod,
	MergeWorktree,
	type Plan,
	pickBlockers,
	type QueueOptions,
	readPull,
	requiredChecks,
	resolveQueue,
	SETTLE_RETRIES,
	unclearedPick,
	unresolved,
	type Waiting,
} from "./land";
import { type Alerts, alertBody } from "./land-alerts";
import { IDLE_DELAY, type PassState, PermissionRefused, QUEUE_STATE, save, transient } from "./land-daemon";
import { requiredCheckFailures } from "./land-events";
import { type HeadGates, headGates, unpicked } from "./land-gates";
import { git, pinBase, tryGit } from "./land-git";
import { deleteRef, push, pushForbidden, remoteHead } from "./land-head";
import { carriedBy, post, quoted } from "./land-publish";
import {
	emptiedSplits,
	lostPushDecision,
	nextPicks,
	type PickKey,
	promotionDecision,
	type QueueMachineEvent,
	type QueueMachineHead,
	type QueueMachineState,
	singletons,
	timedOutBeforeStart,
	transitionQueue,
} from "./land-queue-kernel";
import {
	advanceRemovals,
	announceDrop,
	endPick,
	type Recovery,
	readRemoval,
	removalPath,
	requeuedHeads,
	unreviewedHead,
} from "./land-recovery";
import { CLAIM, closeSuperseded, type Superseding } from "./land-supersede";
import {
	AFTER,
	account,
	because,
	type FailedJob,
	failingJobs,
	jobBlocks,
	listed,
	login,
	type QueuePick,
	type Removal,
	removalLog,
} from "./land-watch";
import { runnerFailure, runnerShutdown, transientInfraFailure } from "./land-watch-flaky";
import { branchesAt } from "./land-watch-red";

/** Whether a pick is a release-plz release PR, which lands alone so GitHub ties its release commit to it alone. */
const isRelease = ({ branch }: Entry) => branch.startsWith("release-plz-") || branch.startsWith("release-plz/");

/** Every result once all of `work` has ended, so nothing is still running when the first failure is thrown. */
async function settled<T>(work: Promise<T>[]): Promise<T[]> {
	await Promise.allSettled(work);
	return Promise.all(work);
}

/** Where a base's builds are pushed, outside the reserved `quest/` namespace, for the queue workflow to build. */
const queuePrefix = (base: string) => `quest-queue/${base}/`;

/** Find empty grouping READMEs in nested quest roots without editing those trees. */
function nestedEmptiedEpics(root: string, before: string, after: string): string[] {
	const paths = (ref: string) => git(root, ["ls-tree", "-r", "-z", "--name-only", ref]).split("\0").filter(Boolean);
	const beforePaths = paths(before);
	const afterPaths = paths(after);
	const roots = new Set<string>();
	for (const path of [...beforePaths, ...afterPaths]) {
		const marker = path.indexOf("/quest/");
		if (marker >= 0) roots.add(path.slice(0, marker + 1));
	}
	const found: string[] = [];
	for (const prefix of roots) {
		const relative = (path: string) => path.slice(prefix.length);
		const questPrefix = `${prefix}quest/`;
		const beforeQuest = beforePaths.filter((path) => path.startsWith(questPrefix) && isQuest(relative(path)));
		const afterQuest = afterPaths.filter((path) => path.startsWith(questPrefix) && isQuest(relative(path)));
		const afterSet = new Set(afterQuest);
		const removed = beforeQuest.filter((path) => !afterSet.has(path)).map(relative);
		if (removed.length === 0) continue;
		const staged: Source[] = afterQuest.map((path) => {
			const blob = tryGit(root, ["cat-file", "blob", `${after}:${path}`]);
			if (blob.status !== 0) throw new Error(`cannot read blob ${after}:${path}: ${blob.stderr.trim()}`);
			return { path: relative(path), text: blob.stdout };
		});
		const exists = new Set<string>();
		for (const path of afterPaths.filter((path) => path.startsWith(prefix)).map(relative)) {
			const parts = path.split("/");
			for (let length = 1; length <= parts.length; length++) exists.add(parts.slice(0, length).join("/"));
		}
		const emptied = emptiedEpics(staged, new Map(), removed, (candidate) => exists.has(candidate));
		for (const path of emptied) if (!permanent(path)) found.push(prefix + path);
	}
	return [...new Set(found)].sort();
}

/** The one branch every candidate on `base` is pushed to. */
export const candidateBranch = (base: string) => `${queuePrefix(base)}candidate`;

/** Minutes a pushed candidate may show no workflow run before the queue counts its push as lost. */
export const LOST_PUSH_GRACE = 5;
/** Times the queue pushes a candidate again after GitHub Actions lost its push, before reporting a stall. */
export const LOST_PUSH_RETRIES = 2;

/** Grace period for GitHub's delayed branch activity indexing, anchored to auto-merge's server timestamp. */
export { ACTIVITY_GRACE_MS } from "./land";

const activityLagDetail = (entry: Pick<Entry, "enabledAt">) =>
	`GitHub push activity has not listed this bot head within ${ACTIVITY_GRACE_MS / 60_000} minutes of auto-merge being enabled at ${entry.enabledAt}`;
const activityWaitingDetail = (entry: Pick<Entry, "enabledAt">) =>
	`GitHub has not listed this bot push in branch activity yet; the queue waits up to ${ACTIVITY_GRACE_MS / 60_000} minutes from ${entry.enabledAt} before failing closed`;

/**
 * Times GitHub may refuse to put a moved head branch back, each at least {@link IDLE_DELAY} after the last counted one,
 * before the queue ejects its PR and lands the others.
 */
export const RESTORE_ATTEMPTS = 3;

/** What the own queue needs beyond the API: the daemon's private repository, its pushes, and its reads. */
export interface OwnQueue extends Recovery, Pick<QueueOptions, "candidateChecks" | "agentRules"> {
	report?: import("./land-events").QueueReporter;
	/** Where outages only a person or an agent can clear are posted, when configured. */
	alerts?: Alerts;
	state: string;
	method: LandMethod;
	/** Most picks one candidate holds; above 1 only with `squash`. */
	batch: number;
	/** Minutes a candidate may build before it fails as timed out. */
	timeout: number;

	/** Eject picks whose head is outside the repository before their build is pushed, for a private queue runner. */
	refuseForks?: boolean;
	/** Whether this process has pruned the queue branches an earlier one left behind. */
	pruned?: boolean;
	/** Each unbuilt pick's `arming head base` this process last checked, so it checks and logs once for each. */
	triaged?: Map<number, string>;
	/**
	 * Whether each queued pick's head, at `base head`, was covered by the verified review gate when this process last
	 * asked, so an idle pass asks GitHub nothing. The gate applies to ordinary paths as well as protected ones.
	 */
	reviewed?: Map<number, { key: string; covered: boolean }>;
	/** Each queued pick's {@link headGates} at `enabledAt base head`, read again before a landing. */
	gates?: Map<number, { key: string; gates: HeadGates }>;
	/** Unresolved candidate-check warnings emitted on the last pass, so unchanged misconfigurations log once. */
	warnedChecks?: Set<string>;
}

type DropReason = "failed_checks" | "checks_timed_out" | "merge_conflict";

/** A commit's author, as `git commit-tree` takes it. */
interface Author {
	name: string;
	email: string;
}

/** One pick in a candidate: its own commit on the one before it. */
interface Member {
	/** The pick as the queue resolved it when the candidate was made; `approved` is the head under test. */
	entry: Entry;
	/** The pick it belongs to, which a retry preserves. */
	pick: QueuePick;
	/** Whether its commit squashes the pick or merges it, keeping the pick's head as a second parent. */
	method: LandMethod;
	author: Author;
	/** The message of its commit, for a re-push with a fresh timestamp. */
	message: string;
	commit: string;
	tree: string;
	/**
	 * The issues it links as closing, `owner/repo#N`, named in its commit's `Closes` lines on the default branch, so
	 * GitHub closes them as the base push lands it even when it does not mark the PR merged; empty elsewhere.
	 */
	closes: string[];
}

/** The candidate under test, in `queue.json`, from its push until it lands or is given up. */
interface Candidate {
	/** The base it is built on. */
	base: string;
	members: Member[];
	tip: string;
	started: string;
	/**
	 * Pushes of this candidate GitHub Actions started no workflow run for, which the queue pushed again; `stalled`
	 * once it stopped retrying and reported the stall.
	 */
	lost?: { pushes: number; stalled: boolean };
	/** Whether it was already pushed again, intact, after its runner or other infrastructure failed it. */
	infraRetried?: true;
	/** First observation of a transient infrastructure failure, so its cooldown survives a restart. */
	transient?: { at: number };
	/** Record progress before the fast-forward, so a restart can finish the landing. */
	landing?: Landing;
}

/** A landing in progress: the PRs told so far, and the head branches moved to their landed commits ahead of the base. */
interface Landing {
	settled: number[];
	/** Whether the candidate base push reached the remote, persisted for crash-safe reducer replay. */
	basePushed?: boolean;
	/**
	 * Same-repository head branches recorded before their push to the member's landed commit, as GitHub marks a PR
	 * merged only when the base push brings in the head it already has. Restored, by lease, if the base never moves.
	 */
	heads: Head[];
}

/** A PR's head branch the landing moves from the tested head to its landed commit. */
interface Head extends QueueMachineHead {
	/** GitHub's refusals of putting it back by a rule or permission, never an outage, and when the last counted was. */
	refused?: { count: number; at: number };
}

/** A drop being recorded, so a restart finishes it: the watcher's removal, and the PR's comment and its jobs. */
interface Drop {
	entry: Entry;
	removal: Removal;
	comment: string;
	blocks: string[];
}

/** Everything the own queue keeps across passes. */
interface QueueState {
	active?: Candidate;
	/** Members ended during this candidate, retained across a restore restart before the candidate is forgotten. */
	ended?: PickKey[];
	/**
	 * The picks of the last failed candidate that holds more than one, in pick order, those not yet landed or dropped.
	 * The bisection's tree stays implicit: the next candidate is their first half, less any pick that conflicts with
	 * those ahead of it.
	 */
	suspects: PickKey[];
	drop?: Drop;
	/** Disarming may have reached GitHub before the watcher could post its reason. */
	ejection?: { item: Ejection; summary?: string };
	/** Landed PRs whose `Supersedes:` lines are still to act on. */
	superseding?: Superseding[];
	/** Landings kixel.quest has not taken yet, to post again on later passes. */
	unreported?: QueueEvent[];
}

/** What a PR's queue check shows. */
type View = {
	status: "queued" | "in_progress" | "completed";
	conclusion?: "success" | "failure" | "neutral";
	title: string;
	summary: string;
	url?: string;
	/** The failing jobs of a drop, which its queue event carries. */
	jobs?: FailedJob[];
	/** Required-check failures without a matching Actions job, for queue telemetry only. */
	queueFailures?: QueueFailure[];
};

/** The queue check each PR last got, in `queue-checks.json`, so a pass writes only what changed. */
interface Shown {
	head: string;
	id: number;
	status: View["status"];
	title: string;
	summary: string;
	url?: string;
}

const statePath = (state: string) => join(state, QUEUE_STATE);
const shownPath = (state: string) => join(state, "queue-checks.json");

/** The queue's saved state, refusing what an older daemon left, whose formats do not carry over. */
function readState(state: string): QueueState {
	const older = (path: string) =>
		new Error(`${path} is from an older quest's queue; finish that queue with the older quest, or remove the file`);
	const fallback = join(state, "fallback.json");
	if (existsSync(fallback)) throw older(fallback);
	const path = statePath(state);
	if (!existsSync(path)) return { suspects: [] };
	const data = JSON.parse(readFileSync(path, "utf8")) as QueueState;
	if (
		!Array.isArray(data.suspects) ||
		(data.ended !== undefined &&
			(!Array.isArray(data.ended) ||
				data.ended.some(
					(pick) =>
						!pick || typeof pick !== "object" || typeof pick.number !== "number" || typeof pick.enabledAt !== "string",
				)))
	)
		throw older(path);
	const active = data.active;
	if (
		active &&
		(!active.members.every(
			({ closes, method }) => Array.isArray(closes) && (method === "squash" || method === "merge"),
		) ||
			(active.landing && !Array.isArray(active.landing.heads)))
	)
		throw older(path);
	return data;
}

/**
 * A pick's message with the markers that keep GitHub Actions from running on a push, such as `[skip ci]`, unbracketed:
 * CI would not build the candidate, which would then wait on its checks forever.
 */
const unskipped = (message: string) =>
	message.replace(/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/gi, (_, marker: string) => `(${marker})`);

/**
 * The `Co-authored-by:` trailers a squash of `head` onto `base` keeps, as GitHub's squash merge does: one for each
 * other author of its own commits, and each co-author they name, empty when there are none.
 */
function coAuthors(root: string, base: string, head: string, author: Author): string {
	// One log: each commit's author on an `a` line and its co-author trailers on `t` lines, authors first.
	const lines = git(root, [
		"log",
		"--format=a%an <%ae>%nt%(trailers:key=Co-authored-by,valueonly,unfold,separator=%x0At)",
		"--no-merges",
		`${base}..${head}`,
	]).split("\n");
	const people = ["a", "t"]
		.flatMap((kind) => lines.filter((line) => line.startsWith(kind)).map((line) => line.slice(1)))
		.filter((line) => /<[^>]+>$/.test(line.trim()));
	const seen = new Set([author.email.toLowerCase()]);
	const trailers: string[] = [];
	for (const person of people.map((line) => line.trim())) {
		const email = /<([^>]+)>$/.exec(person)![1]!.toLowerCase();
		if (seen.has(email)) continue;
		seen.add(email);
		trailers.push(`Co-authored-by: ${person}`);
	}
	return trailers.length ? `\n\n${trailers.join("\n")}` : "";
}

/**
 * The `Discovered by <name>, as vulnerability <ID>.` lines a squash of `head` onto `base` keeps, once each: scanners
 * look for them on the base to learn which findings were fixed, and git reads no trailer in them.
 */
function credits(root: string, base: string, head: string): string {
	const lines = git(root, ["log", "--format=%B", "--no-merges", `${base}..${head}`])
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => /^Discovered by \S.*, as vulnerability \S+\.$/.test(line));
	return lines.length ? `\n\n${[...new Set(lines)].join("\n")}` : "";
}

const numbers = (members: { entry: Entry }[]) => members.map((member) => member.entry.number).join(",");

/** Snapshot of an actively building candidate, for lightweight conditional check polling between full passes. */
export interface ActiveBuild {
	/** The candidate's tip, which its checks report on. */
	commit: string;
	/** Whether any required check accepts commit statuses (no pinned app), so `/commits/:sha/status` is polled too. */
	checkStatuses: boolean;
	/** SHA-256 digest of the commit's REST check-runs (and optional status) response from the last full pass. */
	digest: string;
}

/** One pass of the own queue: its log lines, daemon cadence state, and active build snapshot when one is running. */
interface OwnPassResult {
	lines: string[];
	state: PassState;
	/** Present when a non-stalled candidate is actively in flight and eligible for lightweight check polling. */
	activeBuild?: ActiveBuild;
}

/**
 * SHA-256 digest of commit `sha`'s REST check-runs (and commit statuses when `checkStatuses` is true).
 * Conditional GETs revalidate by ETag via {@link ResponseCache} so unchanged polls return 304 at zero REST quota.
 */
async function commitChecksDigest(
	github: GitHub,
	repository: Repository,
	sha: string,
	checkStatuses: boolean,
): Promise<string> {
	const name = `${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
	const hash = createHash("sha256");
	const append = async (path: string) => {
		for (let next: string | undefined = path; next; ) {
			const response = await github.request(next);
			hash.update(await response.text());
			hash.update("\0");
			next = link(response, "next");
		}
	};
	await append(`/repos/${name}/commits/${sha}/check-runs?filter=all&per_page=100`);
	if (checkStatuses) await append(`/repos/${name}/commits/${sha}/status?per_page=100`);
	return hash.digest("hex");
}

/**
 * Check whether an active candidate needs a full pass: returns `true` when its tip's conditional REST check-runs (or
 * commit-status) response changed since `active.digest`, or the queue's record moved on from it.
 */
export async function activeBuildChanged(
	repository: Repository,
	queue: Pick<OwnQueue, "state">,
	active: ActiveBuild,
	deps: GitHubDependencies,
): Promise<boolean> {
	const current = readState(queue.state);
	if (current.ejection || current.drop || current.active?.tip !== active.commit || current.active.landing) return true;
	const digest = await commitChecksDigest(new GitHub(deps), repository, active.commit, active.checkStatuses);
	return digest !== active.digest;
}

/** Rule types that mark a branch as long-lived, whose history the queue must never rewrite. */
const GUARDED_RULES = new Set([
	"deletion",
	"non_fast_forward",
	"update",
	"pull_request",
	"required_status_checks",
	"merge_queue",
]);

/** A pick stopped qualifying while the base push was waiting for a credential or another attempt. */
class ChangedPick extends Error {
	constructor(readonly entry: Entry) {
		super(`PR ${entry.number} no longer stands`);
	}
}

/** The pass's GitHub, its repository's name, the App's login, and the queue's own settings. */
class Queue {
	readonly github: GitHub;
	readonly name: string;
	readonly remote: string;
	readonly lines: string[] = [];
	/** The PRs this pass dropped, landed, or ejected, which its plan may still list as picks. */
	readonly ended = new Set<number>();
	/** Only quarantined members survive a restart, keyed by the pick that was quarantined. */
	private persistedEnded: PickKey[] = [];
	/** The sync PRs this pass found, which land as merge commits. */
	readonly syncs = new Set<number>();
	/**
	 * Whether this pass landed a candidate, which moves the base the next one needs, or gave one up at its landing, so
	 * the next one waits for the next pass's fresh read of the picks.
	 */
	settled = false;
	data: QueueState;
	private shown: Record<number, Shown>;
	/** The repository's default branch, read once a landing needs it. */
	private defaultBranch?: string;

	constructor(
		readonly repository: Repository,
		readonly base: string,
		readonly queue: OwnQueue,
		readonly deps: GitHubDependencies,
		readonly app: string,
	) {
		this.github = new GitHub(deps);
		this.name = `${repository.owner}/${repository.repo}`;
		this.remote = baseRemote({ repository: this.name });
		const path = shownPath(queue.state);
		this.shown = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<number, Shown>) : {};
		this.data = readState(queue.state);
		for (const pick of this.data.ended ?? []) {
			this.ended.add(pick.number);
			this.persistedEnded.push(pick);
		}
	}

	/** How `entry` lands: as the queue does, except that a sync PR lands as a merge commit. */
	methodOf(entry: Entry): LandMethod {
		return this.syncs.has(entry.number) ? "merge" : this.queue.method;
	}

	/** Apply a pure lifecycle transition, then let the surrounding method interpret its effects. */
	transition(event: QueueMachineEvent) {
		const active = this.data.active;
		const state: QueueMachineState = {
			suspects: this.data.suspects,
			...(active
				? {
						active: {
							members: active.members.map(({ entry }) => entry.number),
							retried: active.infraRetried === true,
							landing: active.landing !== undefined,
							basePushed: active.landing?.basePushed,
							heads: active.landing?.heads.map(({ number, ref, from, to }) => ({ number, ref, from, to })),
							settled: active.landing?.settled,
							lostPushes: active.lost?.pushes ?? 0,
							lostStalled: active.lost?.stalled === true,
						},
					}
				: {}),
			ended: [...this.ended],
		};
		const result = transitionQueue(state, event);
		this.data.suspects = result.state.suspects;
		this.ended.clear();
		for (const number of result.state.ended ?? []) this.ended.add(number);
		if (active && result.state.active) {
			active.infraRetried = result.state.active.retried ? true : undefined;
			if (
				result.state.active.lostPushes !== undefined &&
				(active.lost || event.type === "lost_push" || event.type === "lost_recovered")
			)
				active.lost = { pushes: result.state.active.lostPushes, stalled: result.state.active.lostStalled === true };
			if (result.state.active.landing) {
				active.landing ??= { heads: [], settled: [] };
				const oldHeads = new Map(active.landing.heads.map((head) => [head.number, head]));
				active.landing.heads = (result.state.active.heads ?? []).map(
					({ number, ref, from, to }) => oldHeads.get(number) ?? { number, ref, from, to },
				);
				active.landing.settled = [...(result.state.active.settled ?? [])];
				active.landing.basePushed = result.state.active.basePushed;
			} else if (event.type === "resume") active.landing = undefined;
		} else if (event.type === "fail" || event.type === "abandon") this.data.active = undefined;
		return result.effects;
	}

	/**
	 * Whether `entry` is a sync PR the queue lands as a merge commit, which a squash would sever from its branch's
	 * history: from this repository's own sync branch, as the live `pull` shows it, into the branch the base's own
	 * `quest.toml` names. A string says why the base cannot take that merge commit.
	 */
	async sync(plan: Plan, entry: Entry, pull: ObjectValue): Promise<boolean | string> {
		if (entry.repository === null || isFork(pull, this.name)) return false;
		const branch = string(pull.headRefName);
		if (branch !== PROMOTION && (this.queue.method === "merge" || branch !== BACK_SYNC)) return false;
		const { root } = this.queue;
		const { sha } = plan.base;
		await this.fetchHead(sha);
		pinBase(root, plan.base.ref, sha);
		const branches = branchesAt(root, sha);
		if (branches === null) return `${this.base}'s quest.toml at ${sha} does not name its merge and stable branches`;
		if (this.base !== (branch === PROMOTION ? branches.stable : branches.merge)) return false;
		if (plan.mergeRefusal) return plan.mergeRefusal;
		if (branch === PROMOTION) {
			const verdict = await this.preview(entry.approved, sha, described(pull).body);
			if (verdict !== "allow") return verdict;
		}
		return true;
	}

	/** A release or body edit can invalidate a green candidate without moving either branch. */
	async preview(main: string, stable: string, body: string) {
		await this.fetchHead(main);
		let versioned: boolean;
		try {
			versioned = requiresPreview((...args) => git(this.queue.root, args), main, stable);
		} catch (error) {
			if (error instanceof WorkflowParseError) return `cannot check the promotion preview in ${quoted(error.message)}`;
			throw error;
		}
		const verdict = promotionDecision(versioned, body, main, stable);
		if (verdict !== "read-release") return verdict;
		const latest = await latestRelease(async (path) =>
			(await this.github.request(`/repos/${this.name}/${path}`)).json(),
		);
		return promotionDecision(versioned, body, main, stable, latest);
	}

	save(): void {
		const { active, drop, suspects, superseding = [], unreported = [] } = this.data;
		const path = statePath(this.queue.state);
		if (active) this.data.ended = [...this.persistedEnded];
		else delete this.data.ended;
		if (this.data.ejection || active || drop || suspects.length > 0 || superseding.length > 0 || unreported.length > 0)
			save(path, this.data, true);
		else for (const file of [path, `${path}.prev`]) rmSync(file, { force: true });
	}

	/** Drop persisted quarantine entries whose PR was armed again as a new pick. */
	reconcileEnded(entries: readonly Pick<PickKey, "number" | "enabledAt">[]): void {
		const current = new Map(entries.map(({ number, enabledAt }) => [number, enabledAt]));
		const kept = this.persistedEnded.filter(
			(pick) => !current.has(pick.number) || current.get(pick.number) === pick.enabledAt,
		);
		if (kept.length === this.persistedEnded.length) return;
		for (const pick of this.persistedEnded) if (!kept.includes(pick)) this.ended.delete(pick.number);
		this.persistedEnded = kept;
		this.save();
	}

	/**
	 * Show `view` on PR `number`'s head `head`, writing only a change, and a new check run once one completed. Queue events
	 * name `candidate`, the head the queue tested, which an ejected PR's branch may have left. {@link settle} reports a
	 * landing itself, to keep it until it is delivered.
	 */
	async show(number: number, head: string, view: View, candidate = head): Promise<void> {
		const shown = this.shown[number];
		if (
			shown?.head === head &&
			shown.status === view.status &&
			shown.title === view.title &&
			shown.summary === view.summary &&
			shown.url === view.url
		)
			return;
		// A head the PR left, as for the landing's move of its branch, keeps no unfinished check.
		if (shown && shown.head !== head && shown.status !== "completed")
			await this.github.request(`/repos/${this.name}/check-runs/${shown.id}`, {
				method: "PATCH",
				body: {
					status: "completed",
					conclusion: "neutral",
					output: { title: "Moved", summary: `This pull request's head moved to ${head}.` },
				},
			});
		const body = {
			status: view.status,
			...(view.conclusion ? { conclusion: view.conclusion } : {}),
			...(view.url ? { details_url: view.url } : {}),
			output: { title: view.title, summary: view.summary },
		};
		let id: number;
		if (shown?.head === head && shown.status !== "completed") {
			await this.github.request(`/repos/${this.name}/check-runs/${shown.id}`, { method: "PATCH", body });
			id = shown.id;
		} else {
			const response = await this.github.request(`/repos/${this.name}/check-runs`, {
				body: { name: QUEUE_CHECK, head_sha: head, ...body },
			});
			id = Number(object(await response.json()).id);
		}
		this.shown[number] = {
			head,
			id,
			status: view.status,
			title: view.title,
			summary: view.summary,
			...(view.url ? { url: view.url } : {}),
		};
		save(shownPath(this.queue.state), this.shown);
		if (view.conclusion === "success") return;
		const state = view.status === "queued" ? "queued" : view.status === "in_progress" ? "testing" : "dropped";
		this.queue.report?.(
			number,
			candidate,
			state,
			state === "dropped" ? { reason: view.summary, jobs: view.jobs, failures: view.queueFailures } : undefined,
		);
	}

	/** Complete the queue check of each PR that left the queue without an outcome, and forget completed ones. */
	async leave(open: Set<number>, why: string): Promise<void> {
		for (const [key, shown] of Object.entries(this.shown)) {
			const number = Number(key);
			if (open.has(number)) continue;
			if (shown.status !== "completed")
				await this.show(number, shown.head, {
					status: "completed",
					conclusion: "neutral",
					title: "Left the queue",
					summary: why,
				});
			delete this.shown[number];
			save(shownPath(this.queue.state), this.shown);
		}
	}

	/** Latest attempt only, so a failed prior attempt never changes a rerun's result. */
	jobs(run: ObjectValue) {
		const path = `/repos/${this.name}/actions/runs/${Number(run.id)}/jobs?filter=latest&per_page=100`;
		return listed(this.github, path, "jobs");
	}

	/** Cancel unfinished builds, leaving a trailing telemetry job alone, and delete the branch. */
	async clear(branch: string): Promise<void> {
		const runs = await listed(
			this.github,
			`/repos/${this.name}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
			"workflow_runs",
		);
		for (const run of runs.filter((item) => item.status !== "completed")) {
			const jobs = await this.jobs(run);
			// A run without visible jobs may still be waiting to start. GitHub can leave a job's status in_progress after setting its conclusion.
			if (
				jobs.length &&
				jobs.every((job) => job.status === "completed" || job.conclusion != null || job.name === "post")
			)
				continue;
			await this.github.request(`/repos/${this.name}/actions/runs/${Number(run.id)}/cancel`, {
				method: "POST",
				allow: [409],
			});
		}
		await this.delete(`refs/heads/${branch}`);
	}

	/** Delete `ref` from the repository, leased to the commit it holds now, if it exists. */
	async delete(ref: string): Promise<void> {
		const sha = await remoteHead(this.queue.root, this.remote, ref, this.queue.read);
		if (sha === null) return;
		await deleteRef(this.queue.root, this.remote, ref, sha, this.queue.token, this.queue.stop);
	}

	/** Give up the active candidate at no cost to its members: its runs and branch go, and the queue forgets it. */
	async abandon(): Promise<void> {
		await this.clear(candidateBranch(this.base));
		this.persistedEnded = [];
		this.transition({ type: "abandon" });
		this.save();
	}

	/**
	 * Clear the queue branches of this base that no candidate holds, as a daemon that crashed between a push and its
	 * record, or an older daemon's per-PR builds, leave them, cancelling their runs so none holds the queue runner.
	 */
	async prune(keep?: string): Promise<void> {
		const prefix = `refs/heads/${queuePrefix(this.base)}`;
		const listing = await this.queue.read(this.queue.root, ["ls-remote", this.remote, `${prefix}*`]);
		for (const line of listing.split("\n").filter(Boolean)) {
			const ref = line.split("\t")[1];
			if (ref.startsWith(prefix) && ref !== `refs/heads/${keep}`) await this.clear(ref.slice("refs/heads/".length));
		}
	}

	/**
	 * The pick an armed PR belongs to, and who its commit names as author. The pick is its arm, unless the App armed a
	 * head the watcher put back in the queue for a pick still going, which that arm continues; once an `unreviewed`
	 * handback paused the pick, anyone's arm of such a head continues it. The author is the PR's, as GitHub's squash
	 * names them, or the pinned head's author for an account GitHub does not give an ID.
	 */
	async pickOf(entry: Entry): Promise<{ pick: QueuePick; author: Author }> {
		const data = await this.github.graphql(
			"query($id: ID!) { node(id: $id) { ... on PullRequest { author { login ... on User { databaseId } } autoMergeRequest { enabledAt enabledBy { login } } } } }",
			{ id: entry.id },
		);
		const node = object(data.node);
		const request = node.autoMergeRequest;
		const by = request == null ? "" : login(object(request).enabledBy);
		const user = node.author == null ? null : object(node.author);
		const author =
			user !== null && typeof user.databaseId === "number"
				? {
						name: string(user.login),
						email: `${user.databaseId}+${string(user.login)}@users.noreply.github.com`,
					}
				: (([name, email]) => ({ name: name!, email: email! }))(
						git(this.queue.root, ["show", "-s", "--format=%an%x00%ae", entry.approved]).split("\0"),
					);
		const own = requeuedHeads(this.queue.state, entry.number);
		if (
			own &&
			(account(by) === this.app || own.paused !== undefined) &&
			own.heads.includes(entry.approved) &&
			entry.enabledAt > own.pick
		)
			return { pick: { by, at: own.pick }, author };
		return { pick: { by, at: entry.enabledAt }, author };
	}

	/** Commit `tree` on `parents` as `author`, by the App, at `date` (seconds), so each push names new SHAs. */
	commit(tree: string, parents: string[], author: Author, message: string, date: number): string {
		const when = `${date} +0000`;
		return git(this.queue.root, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent])], {
			input: message,
			env: {
				...BOT,
				GIT_AUTHOR_NAME: author.name,
				GIT_AUTHOR_EMAIL: author.email,
				GIT_AUTHOR_DATE: when,
				GIT_COMMITTER_DATE: when,
			},
		});
	}

	/** Seconds to date a push's commits with: now, but always after the push it replaces, so its SHAs are new. */
	date(after?: string): number {
		const now = Math.floor(this.deps.now() / 1000);
		return after === undefined ? now : Math.max(now, Math.floor(Date.parse(after) / 1000) + 1);
	}

	/**
	 * Make a candidate of `picks` on `plan`'s base: merge each pick's head onto the one before it with the quest merge
	 * driver and commit it as one squash commit, or as one merge commit when its method is `merge`. A pick
	 * that conflicts with the base itself is dropped for the watcher; one that conflicts only with picks ahead of it
	 * is skipped, to lead a later one, while the picks behind it fill the candidate up to the batch size. Nothing when
	 * every pick conflicts with the base.
	 */
	async assemble(plan: Plan, picks: Entry[]): Promise<Candidate | undefined> {
		const { root, read } = this.queue;
		await read(root, [
			"fetch",
			"--quiet",
			"--no-tags",
			this.remote,
			plan.base.sha,
			...new Set(picks.map((entry) => entry.approved)),
		]);
		pinBase(root, plan.base.ref, plan.base.sha);
		const date = this.date();
		const members: Member[] = [];
		let tip = plan.base.sha;
		const worktree = new MergeWorktree(root, tip);
		try {
			const emptied = new Set<string>();
			for (const entry of picks) {
				if (members.length >= this.queue.batch) break;
				const merged = worktree.merge(entry.approved, tip, "batch");
				if ("reason" in merged) {
					if (members.length > 0) continue;
					const { pick } = await this.pickOf(entry);
					await this.drop(entry, pick, plan.base.sha, "merge_conflict", [], merged.detail);
					continue;
				}
				// Git can add a child cleanly even though an earlier pick removed its README.
				// End the batch before that pick, so it is judged against the base that removal leaves.
				if (emptied.size) {
					// Public quest discovery stays rooted at `quest/`, but landing must notice a child added under any nested
					// `*/quest/` tree after its grouping README was emptied by the preceding pick. Nested trees remain untouched.
					const paths = git(root, ["ls-tree", "-r", "-z", "--name-only", merged.tree]).split("\0").filter(isQuest);
					for (const path of paths) if (path.startsWith("quest/")) emptied.delete(path);
					if (emptiedSplits([...emptied], paths, holds)) break;
				}
				for (const readme of nestedEmptiedEpics(root, tip, merged.tree)) emptied.add(readme);
				for (const readme of merged.emptied) emptied.add(readme);
				const { pick, author } = await this.pickOf(entry);
				const closes = await this.closing(entry);
				const notes =
					(merged.pruned.length ? `\n\nUpdated quest links in ${merged.pruned.join(", ")}.` : "") +
					(merged.settledDeleted.length
						? `\n\nKept the deletion of ${merged.settledDeleted.join(", ")} over edits to its links alone.`
						: "") +
					(merged.emptied.length ? `\n\nRemoved the emptied epics ${merged.emptied.join(", ")}.` : "") +
					(closes.length ? `\n\n${closes.map((reference) => `Closes ${reference}`).join("\n")}` : "");
				const method = this.methodOf(entry);
				// A merge commit's second parent already carries every commit, with its credits and authors.
				const kept =
					method === "merge"
						? ""
						: credits(root, plan.base.sha, entry.approved) + coAuthors(root, plan.base.sha, entry.approved, author);
				const message = unskipped(`${entry.title} (#${entry.number})${notes}${kept}`);
				const parents = method === "merge" ? [tip, entry.approved] : [tip];
				const commit = this.commit(merged.tree, parents, author, message, date);
				members.push({ entry, pick, method, author, message, commit, tree: merged.tree, closes });
				tip = commit;
			}
		} finally {
			worktree.close();
		}
		if (members.length === 0) return undefined;
		return { base: plan.base.sha, members, tip, started: "" };
	}

	/** Record the explanation before disarming. A later arm is a new pick. */
	async disarm(item: Ejection, summary?: string): Promise<void> {
		const paused = requeuedHeads(this.queue.state, item.number);
		if (paused?.paused) endPick(this.queue.state, item.number, paused.pick);
		const pull = await readPull(this.github, item.id);
		if (pull.state !== "OPEN") return;
		const request = pull.autoMergeRequest;
		if (request != null && string(object(request).enabledAt) !== item.enabledAt) return;
		this.data.ejection = { item, summary };
		this.save();
		if (request != null)
			await this.github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id: item.id },
			);
		await this.finishEjection(false);
	}

	/** Only replay a notice. An arm still present after a lost answer must pass the gates afresh. */
	async finishEjection(resuming: boolean): Promise<void> {
		const { item, summary } = this.data.ejection!;
		const { number, head, reason } = item;
		try {
			const pull = resuming ? await readPull(this.github, item.id) : undefined;
			if (!pull || (pull.state === "OPEN" && pull.autoMergeRequest === null && pull.headRefOid === head)) {
				await post(
					this.github,
					{ repository: this.name },
					item,
					`quest land removed this pull request from the queue: ${item.detail}.`,
					"ejected",
					"quest land",
					reason,
				);
				this.lines.push(`ejected ${number} ${reason}`);
				if (summary !== undefined) {
					this.ended.add(number);
					await this.show(number, head, {
						status: "completed",
						conclusion: "failure",
						title: "Removed from the queue",
						summary,
					});
				}
			}
		} catch (error) {
			// A locked PR must not block the whole queue on every subsequent pass.
			if (!(error instanceof GitHubHttpError)) throw error;
			this.deps.warn(`quest land: could not report the ejection of ${number}: ${error.message}`);
		}
		this.data.ejection = undefined;
		this.save();
	}

	/** Eject `entry` for `reason` and show `summary` on its queue check. */
	async refuse(entry: Entry, reason: Reason, detail: string, summary = detail): Promise<void> {
		await this.disarm(ejection(entry, reason, detail), summary);
		this.ended.add(entry.number);
	}

	/**
	 * Check each pick no candidate holds, once for each arming, head, and base, so a hopeless one ends now rather than
	 * once the builds ahead of it finish: malformed `## Caused by` lines eject it, and a conflict with the base drops it
	 * for the watcher, as {@link assemble} does. GitHub runs no PR workflow on a conflicting head, so one waiting on its
	 * checks would otherwise wait unseen. A clean pick keeps its place, logging the checks it still waits on.
	 */
	async preflight(plan: Plan, waits: Waiting[]): Promise<void> {
		const { root, read } = this.queue;
		this.queue.triaged ??= new Map();
		const triaged = this.queue.triaged;
		const key = (entry: Entry) => `${entry.enabledAt} ${entry.head} ${plan.base.sha}`;
		const live = new Set(waits.map(({ entry }) => entry.number));
		for (const number of triaged.keys()) if (!live.has(number)) triaged.delete(number);
		const fresh: Waiting[] = [];
		for (const wait of waits) {
			const { entry } = wait;
			if (wait.activityUnlisted) continue;
			if (triaged.get(entry.number) === key(entry)) continue;
			const pull = await this.livePick(entry);
			if (pull === null) continue;
			const caused = causedByRefusal(pull);
			if (caused !== null) {
				await this.refuse(entry, "caused_by", caused);
				continue;
			}
			// A fork's or uncleared contributor's waiting head is its author's; a queued one passed both checks this pass.
			const waiting = wait.pending.length > 0 || wait.approval;
			if (!waiting || (!isFork(pull, this.name) && (await this.uncleared(entry)) === null)) fresh.push(wait);
		}
		if (fresh.length === 0) return;
		await read(root, [
			"fetch",
			"--quiet",
			"--no-tags",
			this.remote,
			plan.base.sha,
			...new Set(fresh.map(({ entry }) => entry.head)),
		]);
		pinBase(root, plan.base.ref, plan.base.sha);
		const worktree = new MergeWorktree(root, plan.base.sha);
		try {
			for (const { entry, pending } of fresh) {
				const merged = worktree.merge(
					entry.head,
					plan.base.sha,
					// GitHub sees the conflict the batch would settle, so checks still pending will never run.
					pending.length === 0 ? "batch" : undefined,
				);
				if ("reason" in merged) {
					const { pick } = await this.pickOf(entry);
					await this.drop(entry, pick, plan.base.sha, "merge_conflict", [], merged.detail);
				} else if (pending.length > 0) {
					this.lines.push(`waiting ${entry.number} ${entry.head} on ${pending.join(", ")}`);
				}
				triaged.set(entry.number, key(entry));
			}
		} finally {
			worktree.close();
		}
	}

	/**
	 * The live pull request of `entry` while it is still the pick the pass read, so {@link preflight} may end it: open, at
	 * its pinned head, armed by the same request, and unheld (another session holding it may be fixing it). Null otherwise.
	 */
	private async livePick(entry: Entry): Promise<ObjectValue | null> {
		const pull = await readPull(this.github, entry.id);
		const request = pull.autoMergeRequest == null ? null : object(pull.autoMergeRequest);
		return pull.state === "OPEN" &&
			string(pull.headRefOid) === entry.approved &&
			request !== null &&
			string(request.enabledAt) === entry.enabledAt &&
			!isHeld(pull)
			? pull
			: null;
	}

	/** `candidate` committed again with a fresh date, the same trees on the same base, so its push fires a new run. */
	recommit(candidate: Candidate): Candidate {
		const date = this.date(candidate.started);
		let tip = candidate.base;
		const members = candidate.members.map((member) => {
			const parents = member.method === "merge" ? [tip, member.entry.approved] : [tip];
			tip = this.commit(member.tree, parents, member.author, member.message, date);
			return { ...member, commit: tip };
		});
		return { ...candidate, members, tip };
	}

	/** Push `candidate` to the candidate branch for the queue workflow, and record it as the active one. */
	async publish(candidate: Candidate): Promise<void> {
		const { root, read, token } = this.queue;
		const branch = candidateBranch(this.base);
		const ref = `refs/heads/${branch}`;
		// A branch an earlier candidate left behind, as before a crash, is replaced.
		const lease = (await remoteHead(root, this.remote, ref, read)) ?? "";
		// Another checkout may have pushed it, so fetch it to diff workflows against. A head that moved or went away before
		// the fetch fails the pass, and the next pass looks it up again.
		if (lease !== "" && tryGit(root, ["cat-file", "-e", `${lease}^{commit}`]).status !== 0) {
			await read(root, ["fetch", "--quiet", "--no-tags", this.remote, lease]);
		}
		const workflows = touchesWorkflows(root, candidate.base, candidate.tip);
		const pushed = await push(this.github, root, {
			remote: this.remote,
			from: candidate.base,
			to: candidate.tip,
			ref,
			lease,
			workflows,
			token,
		});
		if (pushed.status !== 0) throw new Error(`pushing ${branch} failed: ${pushed.stderr.trim()}`);
		// The timeout and the lost-push grace count from the push, not from a slow fetch and merge.
		candidate.started = new Date(this.deps.now()).toISOString();
		this.data.active = candidate;
		this.transition({
			type: "build",
			members: candidate.members.map(({ entry }) => entry.number),
			retried: candidate.infraRetried === true,
			lostPushes: candidate.lost?.pushes ?? 0,
			lostStalled: candidate.lost?.stalled === true,
		});
		this.save();
		this.lines.push(`building ${numbers(candidate.members)} ${candidate.tip}`);
	}

	/**
	 * Drop `entry`'s pick, as GitHub's queue removes a PR: record it for the watcher, disarm its auto-merge, and say
	 * why on the PR. The drop is recorded first, so a restart finishes it.
	 */
	async drop(
		entry: Entry,
		pick: QueuePick,
		base: string,
		reason: DropReason,
		jobs: (FailedJob & { log: string })[],
		detail = "",
		queueFailures: QueueFailure[] = [],
	): Promise<void> {
		const at = new Date(this.deps.now()).toISOString();
		const number = entry.number;
		const head = entry.head;
		const log = removalLog(
			this.queue.state,
			number,
			at,
			`The queue removed ${entry.url} at ${head} for ${reason}, on ${this.base} at ${base}.${detail ? `\n\n${detail}` : ""}`,
			jobs,
		);
		const fixed: Entry = { ...entry, enabledAt: pick.at, approved: head };
		const runner = reason === "merge_conflict" ? undefined : runnerFailure(jobs);
		const transient = transientInfraFailure(jobs);
		const removal: Removal = {
			event: `queue ${number} ${at}`,
			at,
			number,
			reason,
			actor: this.app,
			head,
			current: head,
			pick,
			verdict: "fix",
			jobs: jobs.map(({ log: _, ...job }) => job),
			...(queueFailures.length ? { queueFailures } : {}),
			log,
			...(runner ? { runner } : {}),
			...(transient ? { transient } : {}),
			failure: {
				plan: { repository: this.name, base: { ref: this.base, sha: base }, queue: [fixed], eject: [] },
				reason: reason === "merge_conflict" ? "merge_conflict" : "failed_checks",
			},
		};
		const blocks = jobBlocks(jobs);
		const missing =
			jobs.length === 0 && reason !== "merge_conflict"
				? `\n\n${detail || "The watcher found no failing job in the queue build's runs."}`
				: "";
		const comment = `quest land watch: the queue removed this pull request at ${head} because ${because(reason, this.app, this.base, "queue")} (\`${reason}\`).${AFTER.fix(head)}${missing}`;
		this.data.drop = { entry, removal, comment, blocks };
		this.data.suspects = this.data.suspects.filter((suspect) => suspect.number !== number);
		this.ended.add(number);
		this.save();
		await this.finishDrop();
	}

	/** Finish recording the pending drop; each step is safe to repeat after a restart. */
	async finishDrop(): Promise<void> {
		const { entry, removal, comment, blocks } = this.data.drop!;
		const number = removal.number;
		// A newer removal's record, as one the watcher took since, stays.
		const latest = (readRemoval(this.queue.state, number)?.at ?? "") <= removal.at;
		if (latest) save(removalPath(this.queue.state, number), removal);
		const pull = await readPull(this.github, entry.id);
		const request = pull.autoMergeRequest == null ? null : object(pull.autoMergeRequest);
		if (pull.state === "OPEN" && request !== null && string(request.enabledAt) === entry.enabledAt)
			await this.github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id: entry.id },
			);
		removal.notice = { text: comment, blocks };
		await announceDrop(
			this.github,
			this.name,
			latest ? this.queue.state : undefined,
			removal,
			this.deps.now(),
			(line) => this.deps.warn(line),
		);
		await this.show(number, entry.head, {
			status: "completed",
			conclusion: "failure",
			title: "Removed from the queue",
			summary: `The queue removed this pull request for \`${removal.reason}\`; its comment says what happens next.`,
			jobs: removal.jobs,
			queueFailures: removal.queueFailures,
		});
		this.data.drop = undefined;
		this.save();
		this.lines.push(`removed ${number} ${removal.reason}`);
	}

	/**
	 * Settle a failed or timed-out candidate. One pick alone is the culprit, dropped for the watcher. A larger one is
	 * pushed again intact, once, when its runner failed before its code ran or shut down mid-step, or infrastructure such
	 * as a binary cache failed it, and is otherwise bisected: its members become the suspects, whose first half builds next, at no cost to any of them.
	 */
	async fail(
		reason: Exclude<DropReason, "merge_conflict">,
		jobs: (FailedJob & { log: string })[],
		detail = "",
		queueFailures: QueueFailure[] = [],
	): Promise<void> {
		const active = this.data.active!;
		const transient = reason === "failed_checks" ? transientInfraFailure(jobs) : undefined;
		const infrastructure =
			(reason === "failed_checks" && (runnerFailure(jobs) ?? runnerShutdown(jobs) ?? transient) !== undefined) ||
			(reason === "checks_timed_out" && timedOutBeforeStart(jobs));
		// Recovery gives a transient outage one daemon interval to clear before spending the one unchanged retry. The
		// active candidate's start is the durable lower bound available before a failure record exists.
		const canRetry = active.members.length > 1 && active.infraRetried !== true;
		if (transient !== undefined && canRetry) {
			const at = active.transient?.at ?? this.deps.now();
			if (active.transient === undefined) {
				active.transient = { at };
				this.save();
			}
			if (this.deps.now() - at < IDLE_DELAY) return;
		}
		const [effect] = this.transition({
			type: "fail",
			infrastructure,
			suspects: active.members.map(({ entry }) => ({ number: entry.number, enabledAt: entry.enabledAt })),
		});
		if (effect?.type === "drop") {
			await this.clear(candidateBranch(this.base));
			const [{ entry, pick }] = active.members;
			return this.drop(entry, pick, active.base, reason, jobs, detail, queueFailures);
		}
		if (effect?.type === "retry") {
			await this.clear(candidateBranch(this.base));
			this.lines.push(`retrying ${numbers(active.members)}`);
			return this.publish({ ...this.recommit(active), lost: undefined });
		}
		await this.abandon();
		this.lines.push(`bisecting ${numbers(active.members)}`);
	}

	/**
	 * Land the passing active candidate: once each member still stands as it was tested, record the landing, then
	 * fast-forward the base to the tested tip in one leased push, so every member lands, as exactly the tested tree, or
	 * none does. A member that no longer stands gives the candidate up at no cost to the rest.
	 */
	async land(resolvesThreads: boolean): Promise<void> {
		const active = this.data.active!;
		// Actions may wait for quota. Revalidate the picks after that wait, before moving any head, their reviews included:
		// the commit a head moves to has none, so the verdict on the tested head carries to it.
		for (const member of active.members) {
			this.queue.stop?.throwIfAborted();
			// The retirement's backport reference can change without moving its head.
			// Judge file policy and review against the same fresh exemption before moving any branch.
			const { entry } = member;
			const gates = await this.gates(entry, active.base, true);
			if (
				fileBlockers({
					...gates,
					head: entry.head,
					picked: entry.approved,
					manualPick: entry.manualPicker !== undefined,
				}).length
			)
				return this.giveUp(entry);
			const [stands, review] = await Promise.all([
				this.standsAt(member, entry.approved, resolvesThreads, gates),
				this.unreviewed(entry, active.base, gates),
			]);
			if (!stands || review.why !== null) return this.giveUp(member.entry);
		}
		this.transition({ type: "pass" });
		this.save();
		// At once, so a writer has the least time to push under the landing. One that throws leaves the landing recorded,
		// and the next pass puts the heads back.
		const moved = await settled(active.members.map((member) => this.moveHead(member)));
		const refused = active.members.find((_, index) => !moved[index]);
		if (refused) return this.giveUp(refused.entry);
		// GitHub must show each moved head before the base push, or it never marks the PR merged.
		const landingState = active.landing;
		if (!landingState) return this.giveUp(active.members[0]!.entry);
		const { heads } = landingState;
		const landing = active.members.filter(({ entry }) => heads.some((head) => head.number === entry.number));
		const shows = await settled(landing.map(({ entry, commit }) => this.shows(entry, commit)));
		const lagging = landing.find((_, index) => !shows[index]);
		if (lagging) return this.giveUp(lagging.entry);
		const { root, read, token } = this.queue;
		let pushed: GitResult;
		try {
			pushed = await push(this.github, root, {
				remote: this.remote,
				from: active.base,
				to: active.tip,
				ref: `refs/heads/${this.base}`,
				workflows: touchesWorkflows(root, active.base, active.tip),
				token,
				// A release, body edit or withdrawal can invalidate a pick without breaking the base lease.
				beforePush: async () => {
					for (const member of active.members) {
						this.queue.stop?.throwIfAborted();
						const moved = heads.find((head) => head.number === member.entry.number);
						if (!(await this.standsAt(member, moved?.to ?? member.entry.approved, resolvesThreads)))
							throw new ChangedPick(member.entry);
					}
				},
			});
		} catch (error) {
			if (error instanceof ChangedPick) return this.giveUp(error.entry);
			throw error;
		}
		if (pushed.status !== 0 && !(await this.reached())) {
			this.transition({ type: "base_push", reached: false });
			this.save();
			await this.restoreHeads();
			this.transition({ type: "resume" });
			this.save();
			await read(root, ["fetch", "--quiet", "--no-tags", this.remote, this.base]);
			if (git(root, ["rev-parse", "FETCH_HEAD"]) !== active.base) {
				// The base moved since the pass read it: the next pass rebuilds on it.
				this.lines.push(`rebuilding ${numbers(active.members)}`);
				this.settled = true;
				return this.abandon();
			}
			throw new Error(`fast-forwarding ${this.base} to ${active.tip} failed: ${pushed.stderr.trim()}`);
		}
		this.transition({ type: "base_push", reached: true });
		this.save();
		await this.settle();
	}

	/**
	 * Whether GitHub shows open PR `entry` at the head the landing moved it to, once it catches up on the push: its
	 * commit list too, which can lag the head and without which its signals cannot be read.
	 */
	async shows(entry: Entry, head: string): Promise<boolean> {
		for (let attempt = 0; ; attempt++) {
			const pull = await readPull(this.github, entry.id);
			const shown = string(pull.headRefOid);
			if (pull.state !== "OPEN" || ![entry.approved, head].includes(shown)) return false;
			const nodes = array(object(pull.commits).nodes);
			// A force-push can update the head before GitHub has populated the first commit node. Keep settling until
			// that transient empty connection is replaced instead of treating it as a successful landing.
			if (shown === head && nodes.length > 0 && object(object(nodes[0]).commit).oid === head) return true;
			if (attempt >= SETTLE_RETRIES) return false;
			await this.github.pause(500 * 2 ** attempt);
		}
	}

	/**
	 * Whether `member` may still land with GitHub showing its PR at `head`: open, armed by the same request, with no
	 * changes requested, no failed review, unanswered signal, or, when the base `resolvesThreads`, unresolved thread,
	 * unheld, cleared, waiting on nothing, needing no person's pick it lacks, linking the issues its commit closes, and,
	 * landing as a merge commit in a squash queue, still from the sync branch it was built from. `fresh` supplies the gates
	 * reread before moving the head.
	 */
	async standsAt(
		{ entry, closes, method }: Member,
		head: string,
		resolvesThreads: boolean,
		fresh?: HeadGates,
	): Promise<boolean> {
		const pull = await readPull(this.github, entry.id);
		const request = pull.autoMergeRequest == null ? null : object(pull.autoMergeRequest);
		if (
			pull.state !== "OPEN" ||
			request === null ||
			string(request.enabledAt) !== entry.enabledAt ||
			string(pull.headRefOid) !== head ||
			pickBlockers(pull, { unreviewed: failedReview(pull, entry.approved) }).length > 0 ||
			pull.headRefName !== entry.branch ||
			(method !== this.queue.method && isFork(pull, this.name))
		)
			return false;
		// A moved head's own commit is newer than any comment it left unanswered, so it carries the pick's.
		const carried = carriedFrom(
			head,
			entry.approved,
			entry.enabledAt,
			carriedBy(this.queue.state, entry.number, entry.approved),
		);
		const [held, threads, uncleared, closing, unpicked] = await Promise.all([
			readSignals(this.github, this.repository, [entry.number], carried && new Map([[entry.number, carried]])),
			resolvesThreads ? unresolved(this.github, entry.id) : 0,
			// The PR body may have changed since this pass's check, and a contributor's lands only as its pass read it.
			this.uncleared(entry),
			this.closing(entry),
			this.unpicked(entry, pull, this.data.active!.base, fresh),
		]);
		const read = held.get(entry.number)!;
		return (
			read.head === head &&
			threads === 0 &&
			unpicked === null &&
			pickBlockers(pull, { signals: read.signals, uncleared }).length === 0 &&
			// The issues it closes are in its commit, so a change since gives the candidate up for one that names them.
			closing.join("\n") === closes.join("\n") &&
			(fresh !== undefined ||
				entry.branch !== PROMOTION ||
				!this.syncs.has(entry.number) ||
				(await this.preview(head, this.data.active!.base, described(pull).body)) === "allow")
		);
	}

	/**
	 * Give the active candidate up at its landing for `entry`, which no longer stands, putting back any head it moved;
	 * the next pass's checks eject a pick that no longer qualifies, and rebuild the rest.
	 */
	async giveUp(entry: Entry): Promise<void> {
		const active = this.data.active!;
		if (active.landing) {
			this.transition({ type: "base_push", reached: false });
			this.save();
			await this.restoreHeads();
			this.transition({ type: "resume" });
			this.save();
		}
		this.lines.push(`refused ${entry.number}`);
		this.settled = true;
		return this.abandon();
	}

	/**
	 * Before the base moves, push a squash pick's same-repository topic branch, still at the tested head, to its landed
	 * commit, leased so a writer's push is never replaced: GitHub marks a PR merged only when a base push brings in the
	 * head it already shows, never when the head moves onto the base after. A long-lived branch never moves. False when
	 * a writer's push beat the move, so the pick no longer stands.
	 */
	async moveHead({ entry, commit, method }: Member): Promise<boolean> {
		if (method !== "squash") return true;
		const pull = object(await (await this.github.request(`/repos/${this.name}/pulls/${entry.number}`)).json());
		if (pull.state !== "open") return true;
		const holder = object(pull.head).repo == null ? null : object(object(pull.head).repo);
		if (holder === null || string(holder.full_name).toLowerCase() !== this.name.toLowerCase()) return true;
		if (string(object(pull.head).sha) !== entry.approved) return true;
		const ref = string(object(pull.head).ref);
		if (await this.longLived(ref)) return true;
		const head: Head = { number: entry.number, ref, from: entry.approved, to: commit };
		// Recorded first, so a restart before the base moves restores a branch whose push's answer was lost.
		this.transition({ type: "head_move", head });
		this.save();
		try {
			if ((await this.pushHead(head.from, head.to, ref)).status === 0) return true;
		} catch (error) {
			// A token the App may not have, as for a base that changed workflows since, refuses the push like a rule does.
			if (!(error instanceof PermissionRefused)) throw error;
		}
		// A push GitHub took whose answer was lost keeps its record; a read that fails keeps it too, for a later restore.
		const at = await remoteHead(this.queue.root, this.remote, `refs/heads/${ref}`, this.queue.read);
		if (at === head.to) return true;
		this.transition({ type: "head_restore", number: head.number });
		this.save();
		// Refused at the tested head, as for a rule the App does not bypass, the PR is closed once it lands; moved by a
		// writer, or deleted, it no longer stands, though GitHub may not show it yet.
		return at === head.from;
	}

	/** Push head branch `ref` from `from` to `to`, leased on `from`. */
	pushHead(from: string, to: string, ref: string) {
		const workflows = touchesWorkflows(this.queue.root, from, to);
		return push(this.github, this.queue.root, {
			remote: this.remote,
			from,
			to,
			ref: `refs/heads/${ref}`,
			workflows,
			token: this.queue.token,
		});
	}

	/**
	 * Put each head branch the landing moved back on its tested head once the base did not move, so none is left on a
	 * commit that never landed. A branch a writer pushed since keeps their push; one still on the unlanded commit fails
	 * loud, keeping the landing for the next pass to restore, until GitHub has refused it {@link RESTORE_ATTEMPTS} times.
	 */
	async restoreHeads(): Promise<void> {
		const landing = this.data.active!.landing!;
		let failure: Error | undefined;
		for (const head of [...landing.heads]) {
			this.queue.stop?.throwIfAborted();
			const at = () => remoteHead(this.queue.root, this.remote, `refs/heads/${head.ref}`, this.queue.read);
			// Read first, since a push that never reached a branch leaves nothing to restore, whatever refused it.
			if ((await at()) !== head.to) continue;
			let refusal: string;
			let forbidden: boolean;
			try {
				const pushed = await this.pushHead(head.to, head.from, head.ref);
				if (pushed.status === 0 || (await at()) !== head.to) continue;
				refusal = pushed.stderr.trim();
				forbidden = pushForbidden(pushed);
			} catch (error) {
				if (!(error instanceof PermissionRefused)) throw error;
				refusal = error.message;
				forbidden = true;
			}
			if (forbidden) {
				const now = this.deps.now();
				const elapsed = head.refused && now - head.refused.at;
				// The daemon retries a failed pass within seconds, which says nothing new about a refusal.
				if (elapsed === undefined || elapsed < 0 || elapsed >= IDLE_DELAY) {
					head.refused = { count: (head.refused?.count ?? 0) + 1, at: now };
					this.save();
				}
				if (head.refused!.count >= RESTORE_ATTEMPTS) {
					await this.quarantine(head, refusal);
					continue;
				}
			}
			failure ??= new Error(`restoring ${head.ref} to ${head.from} failed: ${refusal}`);
		}
		if (failure) throw failure;
		// Kept until GitHub shows each open PR off the unlanded commit, which the next pass's checks would take for a
		// writer's push.
		for (const head of [...(this.data.active!.landing?.heads ?? [])]) {
			const id = this.data.active!.members.find(({ entry }) => entry.number === head.number)!.entry.id;
			const stale = async () => {
				const pull = await readPull(this.github, id);
				return pull.state === "OPEN" && string(pull.headRefOid) === head.to;
			};
			for (let attempt = 0; await stale(); attempt++) {
				if (attempt >= SETTLE_RETRIES) throw new Error(`GitHub still shows #${head.number} at ${head.to}`);
				await this.github.pause(500 * 2 ** attempt);
			}
			this.transition({ type: "head_restore", number: head.number });
		}
		this.save();
	}

	/**
	 * Stop restoring `head`, whose branch GitHub will not let the queue move back: end its pick, say on its PR how to
	 * restore it, alert, and leave it out of the landing. Without its pick the candidate is given up, so the others build
	 * again. Each step is safe to repeat after a restart.
	 */
	private async quarantine(head: Head, refusal: string): Promise<void> {
		const { number, ref, from, to } = head;
		const { entry } = this.data.active!.members.find((member) => member.entry.number === number)!;
		const detail = `the queue moved \`${ref}\` to its unlanded commit ${to} ahead of a landing that did not happen, and GitHub refused ${RESTORE_ATTEMPTS} times to let it put the branch back at the tested head ${from}`;
		const text = `quest land watch: removed this pull request from the queue: ${detail}. Restore the branch with \`git push --force-with-lease=${ref}:${to} origin ${from}:refs/heads/${ref}\`, let the App push to it, then land it again.\n\n${quoted(refusal)}`;
		// An ejection ends a paused pick, which any arm would otherwise continue.
		const paused = requeuedHeads(this.queue.state, number);
		if (paused?.paused) endPick(this.queue.state, number, paused.pick);
		const pull = await readPull(this.github, entry.id);
		const request = pull.autoMergeRequest == null ? null : object(pull.autoMergeRequest);
		if (pull.state === "OPEN" && request !== null && string(request.enabledAt) === entry.enabledAt)
			await this.github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id: entry.id },
			);
		try {
			await post(
				this.github,
				{ repository: this.name },
				entry,
				text,
				`unrestored ${to}`,
				"quest land watch",
				"restore_refused",
			);
		} catch (error) {
			if (transient(error)) throw error;
			// A PR that takes no comment, such as a locked one, must not hold the others; the alert says it.
			this.deps.warn(`quest land: commenting on ${number} failed: ${String(error)}`);
		}
		await this.show(
			number,
			to,
			{
				status: "completed",
				conclusion: "failure",
				title: "Removed from the queue",
				summary: `Removed since ${detail}.`,
			},
			entry.head,
		);
		// Raised once `to` shows the failed check, which the receiver looks for.
		this.queue.alerts?.raise([this.name, number, to, "restore_refused"], {
			source: "queue",
			key: `queue:${this.name.toLowerCase()}:${number}`,
			title: `${this.name}#${number}: GitHub refused to restore ${ref}`,
			repo: this.name,
			body: alertBody(`${entry.url}: ${detail}.\n\n${refusal}`),
			url: entry.url,
			ref: this.base,
			event: "restore_refused",
			candidate_sha: to,
		});
		this.persistedEnded.push({ number, enabledAt: entry.enabledAt });
		this.transition({ type: "restore_refused", number });
		this.save();
		this.lines.push(`ejected ${number} restore_refused`);
	}

	/** Whether the base holds the active candidate's tip, as after a fast-forward whose answer was lost. */
	async reached(): Promise<boolean> {
		const { root, read } = this.queue;
		await read(root, ["fetch", "--quiet", "--no-tags", this.remote, this.base]);
		const base = git(root, ["rev-parse", "FETCH_HEAD"]);
		pinBase(root, this.base, base);
		return contains(root, this.data.active!.tip, base);
	}

	/**
	 * Finish a landing a restart or a failed request interrupted: settle it once the base holds the tip, or forget it
	 * when the fast-forward never happened, restoring any head branch it moved, for this pass to land or rebuild the
	 * candidate as it stands.
	 */
	async resume(): Promise<void> {
		const effects = this.transition({ type: "restart", reached: await this.reached() });
		this.save();
		if (effects.some(({ type }) => type === "settle")) return this.settle();
		if (!effects.some(({ type }) => type === "restore")) throw new Error("landing restart had no decision");
		await this.restoreHeads();
		this.transition({ type: "resume" });
		this.save();
	}

	/** Tell GitHub each member of the landed candidate landed, then forget the candidate and clear its branch. */
	async settle(): Promise<void> {
		const active = this.data.active!;
		const landing = active.landing!;
		for (const member of active.members) {
			this.queue.stop?.throwIfAborted();
			const number = member.entry.number;
			this.ended.add(number);
			if (landing.settled.includes(number)) continue;
			const moved = landing.heads.some((head) => head.number === number);
			const head = await this.settleMember(member, moved);
			await this.show(number, head, {
				status: "completed",
				conclusion: "success",
				title: "Landed",
				summary: `The queue landed this pull request as ${member.commit}.`,
			});
			// Before the save that settles the member, so a restart never leaves the claim behind.
			await this.deleteClaim(member, moved);
			this.transition({ type: "settle_member", number });
			// Kept by the save that settles the member, so a restart neither loses nor repeats it. It names the head the
			// queue tested, which a landing's move of the PR's branch replaces.
			const event = this.queue.report?.landed(number, member.entry.head, member.commit);
			if (event) this.data.unreported = [...(this.data.unreported ?? []), event];
			this.save();
			this.lines.push(`landed ${number} ${member.commit}`);
		}
		this.deliverLandings();

		const landed = new Set(active.members.map(({ entry }) => entry.number));
		this.data.suspects = this.data.suspects.filter((suspect) => !landed.has(suspect.number));
		// Recorded before the candidate is forgotten, so an outage or a restart leaves them to a later pass.
		const superseding = this.data.superseding ?? [];
		this.data.superseding = [
			...superseding.filter(({ number }) => !landed.has(number)),
			...active.members.map(({ entry, commit }) => ({ number: entry.number, commit })),
		];
		this.save();
		await this.closeSuperseded();
		this.settled = true;
		await this.abandon();
	}

	/**
	 * Delete landed `member`'s claim branch in this repository, if GitHub has not, as a stale one costs every later pass
	 * a look. Its lease is the commit that landed, or the tested head when the landing did not `move` it, so a push since
	 * keeps the branch.
	 */
	private async deleteClaim({ entry, commit }: Member, moved: boolean): Promise<void> {
		if (entry.repository?.toLowerCase() !== this.name.toLowerCase() || !entry.branch.startsWith(CLAIM)) return;
		const { root, read, token } = this.queue;
		const ref = `refs/heads/${entry.branch}`;
		const expected = moved ? commit : entry.approved;
		try {
			if ((await remoteHead(root, this.remote, ref, read)) !== expected) return;
			await deleteRef(root, this.remote, ref, expected, token, this.queue.stop);
		} catch (error) {
			if (transient(error)) throw error;
			// A branch GitHub will not delete, or a push that beat the lease, must not hold the landing.
			this.deps.warn(`quest land: ${String(error)}`);
		}
	}

	/** Post the landings kixel.quest has not taken, forgetting those it has, or all once no server is configured. */
	deliverLandings(): void {
		const { unreported } = this.data;
		if (!unreported) return;
		const left = this.queue.report?.deliver(unreported) ?? [];
		if (left.length === unreported.length) return;
		this.data.unreported = left.length > 0 ? left : undefined;
		this.save();
	}

	/** Close what landed PRs supersede, keeping those to try again on a later pass. It never throws for one. */
	async closeSuperseded(): Promise<void> {
		for (const landed of this.data.superseding ?? []) {
			this.queue.stop?.throwIfAborted();
			const { lines, pending } = await closeSuperseded(
				this.github,
				this.repository,
				this.queue,
				landed,
				this.deps.now(),
			);
			this.lines.push(...lines);
			if (!pending) this.data.superseding = this.data.superseding!.filter((other) => other !== landed);
			if (!pending || lines.length > 0) this.save();
		}
	}

	/**
	 * Tell PR `member` it landed, each step safe to repeat: the landing comment, which names the commit and the head the
	 * queue tested; then wait for GitHub to mark it merged, as it does for a merge commit or a head branch `moved` to
	 * its squash before the base. A PR GitHub does not mark merged is closed, unless it was pushed to since; on the
	 * default branch its commit's `Closes` lines closed its issues. Returns the head to show the landing on: the
	 * PR's, unless it was pushed to since, when it is the head the queue tested.
	 */
	async settleMember({ entry, commit, method }: Member, moved: boolean): Promise<string> {
		const issue = `/repos/${this.name}/issues/${entry.number}`;
		const url = `https://github.com/${this.name}/commit/${commit}`;
		const receipt = landedComment(this.base, commit, entry.approved, url);
		const comments = await this.github.all(`${issue}/comments?per_page=100`);
		// Only the App's own receipt counts, so no one can keep it from posting one by posting its text first.
		if (!comments.some((comment) => login(comment.user) === `${this.app}[bot]` && comment.body === receipt))
			await this.github.request(`${issue}/comments`, { body: { body: receipt } });
		const path = `/repos/${this.name}/pulls/${entry.number}`;
		const read = async () => object(await (await this.github.request(path)).json());
		let pull = await read();
		const head = () => string(object(pull.head).sha);
		// A head at either holds nothing that did not land; one pushed since holds newer work, which stays open.
		const landed = [entry.approved, commit];
		const shown = () => (landed.includes(head()) ? head() : entry.approved);
		if (pull.state === "open" && landed.includes(head())) {
			// GitHub records a moved head after the push answers, so a read right after it can still show the old one.
			if (method === "merge" || moved || head() === commit) {
				if (await this.markedMerged(entry)) return method === "merge" ? entry.approved : commit;
			}
			await this.github.request(path, { method: "PATCH", body: { state: "closed" } });
			// GitHub's close takes no expected head, so a push that beat it is found after, and the PR opened again.
			pull = await read();
			if (!landed.includes(head())) await this.github.request(path, { method: "PATCH", body: { state: "open" } });
		}
		return shown();
	}

	/**
	 * The issues PR `entry` links as closing, as `owner/repo#N` sorted, when it lands on the default branch, the only
	 * one whose pushes close issues; none elsewhere.
	 */
	async closing(entry: Entry): Promise<string[]> {
		if (this.base !== (await this.defaultBranchName())) return [];
		const data = await this.github.graphql(
			`query($id: ID!) { node(id: $id) { ... on PullRequest {
				closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } }
			} } }`,
			{ id: entry.id },
		);
		const references = object(object(data.node).closingIssuesReferences);
		if (Number(references.totalCount) > 100) throw new Error(`#${entry.number} links more than 100 closing issues`);
		return array(references.nodes)
			.map((node) => `${string(object(node.repository).nameWithOwner)}#${Number(node.number)}`)
			.sort();
	}

	/** The repository's default branch, read once. */
	async defaultBranchName(): Promise<string> {
		this.defaultBranch ??= string(
			object(await (await this.github.request(`/repos/${this.name}`)).json()).default_branch,
		);
		return this.defaultBranch;
	}

	/**
	 * Whether head branch `ref` is one the queue must never move, though the App may bypass its rules: the default
	 * branch, or one with classic protection or rules guarding its history, as `main` is when it is the head of a PR
	 * into `release`.
	 */
	async longLived(ref: string): Promise<boolean> {
		if (ref === (await this.defaultBranchName())) return true;
		const { classic, rules } = await requirements(this.github, this.repository, ref);
		return classic || rules.some((rule) => GUARDED_RULES.has(string(rule.type)));
	}

	/** Whether GitHub marks the PR merged within its settling time after the push that landed it. */
	async markedMerged(entry: Entry): Promise<boolean> {
		for (let attempt = 0; ; attempt++) {
			const data = await this.github.graphql("query($id: ID!) { node(id: $id) { ... on PullRequest { state } } }", {
				id: entry.id,
			});
			const state = object(data.node).state;
			if (state === "MERGED") return true;
			if (state !== "OPEN" || attempt >= SETTLE_RETRIES) return false;
			await this.github.pause(500 * 2 ** attempt);
		}
	}

	/** Why `entry`'s pinned head may not build or land, as {@link unclearedPick} says; null when it may. */
	uncleared(entry: Entry): Promise<string | null> {
		return unclearedPick(this.github, this.repository, this.base, entry);
	}

	/**
	 * Why `entry`'s pinned head on commit `base` lacks required review coverage, as
	 * {@link unreviewedHead} says; null when it may land. A review that covered it holds until a landing supplies fresh gates.
	 */
	async unreviewed(
		entry: Entry,
		base: string,
		fresh?: HeadGates,
	): Promise<{ why: string | null; exemption: HeadGates["exemption"] }> {
		const { number, approved } = entry;
		this.queue.reviewed ??= new Map();
		const { reviewed, root, state } = this.queue;
		const key = `${base} ${approved}`;
		const pr = { ...this.repository, number, base: this.base };
		let known = reviewed.get(number);
		if (known?.key !== key) {
			known = { key, covered: false };
			reviewed.set(number, known);
		}
		// Coverage is deliberately sticky between head/base changes. Landing supplies fresh gates.
		if (known.covered && !fresh) return { why: null, exemption: "not_exempt" };
		const gates = fresh ?? (await this.gates(entry, base));
		const { exempt } = gates;
		const why = await unreviewedHead(this.github, pr, approved, state, root, exempt);
		// An unlisted activity result is transient evidence. Do not turn it into a sticky negative cache entry.
		if (why === null || gates.exemption !== "unlisted") known.covered = why === null;
		else reviewed.delete(number);
		return { why, exemption: gates.exemption };
	}

	/** Fetch the pinned head `sha`: a regeneration is proven by replaying it, which needs it before any candidate has. */
	async fetchHead(sha: string): Promise<void> {
		const { root, read } = this.queue;
		if (tryGit(root, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0)
			await read(root, ["fetch", "--quiet", "--no-tags", this.remote, sha]);
	}

	/**
	 * Why landing `entry`, as the live `pull` shows it, on commit `base` still takes a person's pick, as {@link unpicked}
	 * says; null when it may land. What its reviews attest and who picked it hold until a landing supplies fresh gates.
	 */
	async unpicked(entry: Entry, pull: ObjectValue, base: string, fresh?: HeadGates) {
		const pr = { ...this.repository, number: entry.number, base: this.base };
		const gates = fresh ?? (await this.gates(entry, base));
		const result = await unpicked(this.github, pr, pull, gates);
		return result === null ? null : { ...result, exemption: gates.exemption };
	}

	/** The {@link headGates} of `entry`'s pinned head on commit `base`, which hold until a landing supplies fresh gates. */
	async gates({ number, approved, enabledAt, branch }: Entry, base: string, again = false): Promise<HeadGates> {
		this.queue.gates ??= new Map();
		const { gates, state, root } = this.queue;
		// A pick made again may follow a comment this one lacked.
		const key = `${enabledAt} ${base} ${approved} ${branch}`;
		let known = gates.get(number);
		if (known?.key !== key || again) {
			await this.fetchHead(base);
			await this.fetchHead(approved);
			const pr = { ...this.repository, number, base: this.base };
			known = { key, gates: await headGates(this.github, pr, approved, base, state, root, branch) };
			if (known.gates.exemption !== "unlisted") gates.set(number, known);
		}
		return known.gates;
	}

	/** Where the active candidate's required checks stand on its tip, and the runs on the candidate branch. */
	async status(required: RequiredCheck[]) {
		const commit = this.data.active!.tip;
		const checks = await requiredChecks(this.github, this.repository, commit, required);
		const runs = (
			await listed(this.github, `/repos/${this.name}/actions/runs?head_sha=${commit}&per_page=100`, "workflow_runs")
		).filter((run) => run.head_branch === candidateBranch(this.base));
		// Build waits for Windows even when Linux has already decided its result.
		const waiting = required.some(
			(need) =>
				need.name === "Queue build / Build" &&
				(need.app === null || need.app === ACTIONS_APP) &&
				checks.pending.includes(formatCheckSpec(need)),
		);
		if (waiting && !checks.failing.length && runs.some((run) => linuxFailedEarly(run, checks.current)))
			checks.failing.push("Queue build / Linux");
		return { ...checks, runs };
	}
}

/** Both gates must belong to the same live queue run on the candidate, using only the latest check attempts. */
function linuxFailedEarly(run: ObjectValue, current: ObjectValue[]): boolean {
	if (run.status === "completed" || run.path !== ".github/workflows/queue.yml" || run.check_suite_id == null)
		return false;
	const siblings = current.filter(
		(check) => appOf(check) === ACTIONS_APP && object(check.checkSuite).databaseId === run.check_suite_id,
	);
	return (
		siblings.some(
			(check) =>
				check.name === "Queue build / Linux" &&
				["FAILURE", "TIMED_OUT", "CANCELLED"].includes(String(check.conclusion)),
		) &&
		siblings.some(
			(check) =>
				(check.name === "Queue build / Windows" || String(check.name).startsWith("Queue build / Windows / ")) &&
				(check.status === "QUEUED" || check.status === "IN_PROGRESS") &&
				(check.conclusion == null || check.conclusion === "PENDING"),
		)
	);
}

/**
 * Whether a push of `to` over `from` carries a commit that changes a workflow, which GitHub refuses an App without
 * workflow write, even when the tree ends with the same workflows, as when a later pick reverts an earlier one's.
 * The full history reaches a merge commit's second parent even when the merge leaves the first one's workflows.
 */
const touchesWorkflows = (root: string, from: string, to: string): boolean =>
	git(root, ["log", "--full-history", "--format=", "--name-only", `${from}..${to}`, "--", ".github/workflows"]) !== "";

/** Whether `pull`'s head is outside `repository`: in a fork, or in one since deleted. */
const isFork = (pull: ObjectValue, repository: string): boolean =>
	pull.headRepository == null ||
	string(object(pull.headRepository).nameWithOwner).toLowerCase() !== repository.toLowerCase();

/** What a member of the active candidate shows while it builds. */
function building(base: string, active: Candidate, bisecting: boolean, waits: string, url?: string): View {
	const count = active.members.length;
	return {
		status: "in_progress",
		title: bisecting
			? `Bisecting: ${count} suspect${count === 1 ? "" : "s"} on ${base}`
			: count === 1
				? `Building on ${base}`
				: `Building batch of ${count} on ${base}`,
		summary: `The queue is building ${count === 1 ? "this pull request" : `this pull request in a batch of ${active.members.map(({ entry }) => `#${entry.number}`).join(", ")}`} ${active.members[0]!.method === "merge" ? "as a merge commit on" : "squashed onto"} ${base} at ${active.base}${waits}.`,
		...(url ? { url } : {}),
	};
}

/**
 * One pass of the own queue over `base`: finish a drop or a landing a restart interrupted, eject picks GitHub's own
 * records rule out, advance the candidate in progress (land it once its required checks pass on its tip, bisect or
 * drop it once one fails or it runs past its timeout, give it up on a moved base or a departed member), make the next
 * candidate when none builds, and show each pick its place. Then attempt deterministic recovery of pending drops.
 */
export async function ownPass(
	repository: Repository,
	base: string,
	queue: OwnQueue,
	deps: GitHubDependencies,
	cache?: { app?: string },
): Promise<OwnPassResult> {
	const github = new GitHub(deps);
	const app =
		cache?.app ?? account(string(object((await github.graphql("query { viewer { login } }", {})).viewer).login));
	if (cache) cache.app = app;
	const own = new Queue(repository, base, queue, deps, app);
	const { state } = queue;
	queue.stop?.throwIfAborted();
	own.deliverLandings();
	if (own.data.ejection) await own.finishEjection(true);
	let again = false;
	let probeDigest: string | undefined;
	if (own.data.drop) {
		await own.finishDrop();
		again = true;
	}
	queue.stop?.throwIfAborted();
	if (!queue.pruned) {
		await own.prune(own.data.active ? candidateBranch(base) : undefined);
		queue.pruned = true;
	}
	queue.stop?.throwIfAborted();
	if (own.data.active?.landing) {
		await own.resume();
		again = true;
	}
	queue.stop?.throwIfAborted();
	await own.closeSuperseded();
	// Before the queue is read, so a request a push left stale is replaced rather than ejected as `head_moved`.
	queue.stop?.throwIfAborted();
	if (queue.dependabot) own.lines.push(...(await queue.dependabot.pass(deps)));

	queue.stop?.throwIfAborted();
	const seenWarnings = new Set<string>();
	queue.agentRules ??= {};
	const plan = await resolveQueue(
		repository,
		{ base, method: queue.method },
		{
			...deps,
			warn: (message) => {
				if (message.startsWith("quest land: candidate-only check ")) {
					seenWarnings.add(message);
					if (queue.warnedChecks?.has(message)) return;
				}
				deps.warn(message);
			},
		},
		{
			carried: (number, head) => carriedBy(state, number, head),
			rearmed: (number, head, enabledAt, bot) => {
				if (account(bot) !== app) return;
				const removal = readRemoval(state, number);
				if (!removal?.requeuing || removal.repair?.head !== head || (removal.taken && removal.taken !== "armed"))
					return;
				const original = removal.failure?.plan.queue[0];
				if (!original?.manualPicker) return;
				// Bind the first observed arm even after a crash. Compare GitHub timestamps only,
				// since the host clock that recorded the removal can run ahead of GitHub.
				if (removal.rearmedAt === "pending" && Date.parse(enabledAt) >= Date.parse(original.enabledAt)) {
					removal.rearmedAt = enabledAt;
					save(removalPath(state, number), removal);
				}
				if (removal.rearmedAt === enabledAt) return original.manualPicker;
			},
			candidateChecks: queue.candidateChecks,
			agentRules: queue.agentRules,
			exempt: async (entry, sha) => (await own.gates(entry, sha)).exemption,
		},
	);
	queue.warnedChecks = seenWarnings;
	own.reconcileEnded(plan.queue);
	const activityWaiting = new Set<number>();
	const activityGrace = (entry: Entry) => {
		const enabledAt = Date.parse(entry.enabledAt);
		return Number.isFinite(enabledAt) && deps.now() - enabledAt < ACTIVITY_GRACE_MS;
	};
	const required = plan.required;
	if (required.length === 0)
		throw new Error(
			`${own.name}'s ${base} requires no check besides ${LAND_CHECK}, so the queue has no build result to wait for`,
		);
	for (const wait of plan.waiting) {
		queue.stop?.throwIfAborted();
		if (!wait.activityUnlisted || activityGrace(wait.entry)) continue;
		await own.refuse(
			wait.entry,
			wait.activityReason ?? "unreviewed",
			[wait.activityDetail, activityLagDetail(wait.entry)]
				.filter((detail): detail is string => detail !== undefined)
				.join("; "),
		);
	}
	for (const wait of plan.waiting)
		if (wait.activityUnlisted && activityGrace(wait.entry)) activityWaiting.add(wait.entry.number);
	for (const item of plan.eject) {
		queue.stop?.throwIfAborted();
		await own.disarm(item);
	}
	for (const number of queue.reviewed?.keys() ?? [])
		if (!plan.queue.some((entry) => entry.number === number)) queue.reviewed!.delete(number);
	for (const number of queue.gates?.keys() ?? [])
		if (!plan.queue.some((entry) => entry.number === number)) queue.gates!.delete(number);
	const held = new Set<number>();
	for (const entry of plan.queue) {
		queue.stop?.throwIfAborted();
		if (own.ended.has(entry.number)) continue;
		const pull = await readPull(github, entry.id);
		if (isHeld(pull)) {
			held.add(entry.number);
			continue;
		}
		const fork = queue.refuseForks && isFork(pull, own.name);
		const caused = fork ? null : causedByRefusal(pull);
		const waiting = pickBlockers(pull).find(({ code }) => code === "maintainer_wait")?.detail ?? null;
		const barred = fork || caused !== null || waiting !== null;
		const failed = barred ? null : failedReview(pull, entry.approved);
		// A contributor's head builds on the runner, so it waits for a security pass of it and its PR body as they are now.
		const refused = barred || failed !== null;
		const uncleared = refused ? null : await own.uncleared(entry);
		const sync = refused ? false : await own.sync(plan, entry, pull);
		// Judging a regeneration may fetch and replay the head, so an uncleared one is refused first.
		const review =
			refused || uncleared !== null
				? { why: failed, exemption: "not_exempt" as const }
				: await own.unreviewed(entry, plan.base.sha);
		const unreviewed = review.why;
		if (!refused && uncleared === null && unreviewed !== null && review.exemption === "unlisted") {
			if (activityGrace(entry)) {
				activityWaiting.add(entry.number);
				continue;
			}
			await own.refuse(entry, "unreviewed", activityLagDetail(entry));
			continue;
		}
		let reason: Reason = fork
			? "fork_head"
			: caused !== null
				? "caused_by"
				: waiting !== null
					? "maintainer_wait"
					: unreviewed !== null
						? "unreviewed"
						: "security_pass";
		let detail = fork
			? "fork pull requests cannot use the private runner"
			: (caused ?? waiting ?? unreviewed ?? uncleared);
		if (detail === null) {
			const pick = await own.unpicked(entry, pull, plan.base.sha);
			if (pick !== null) {
				({ reason, detail } = pick);
				if (pick.exemption === "unlisted" && pick.unattested) {
					if (activityGrace(entry)) {
						activityWaiting.add(entry.number);
						continue;
					}
					await own.refuse(entry, "unreviewed", activityLagDetail(entry));
					continue;
				}
			}
		}
		if (detail === null) {
			if (sync === true) own.syncs.add(entry.number);
			if (typeof sync !== "string") continue;
			reason = "merge_refused";
			detail = `it syncs release branches, so it lands only as a merge commit, but ${sync}`;
		}
		await own.refuse(entry, reason, detail, fork ? "Fork pull requests cannot use the private runner." : detail);
	}
	/** The live pick `member` was tested as, unless it ended or is held. */
	const standing = ({ entry }: Member) =>
		plan.queue.find(
			(item) =>
				item.number === entry.number &&
				item.enabledAt === entry.enabledAt &&
				item.approved === entry.approved &&
				item.manualPicker === entry.manualPicker &&
				!own.ended.has(item.number) &&
				!held.has(item.number),
		);
	const suspected = (entry: Entry) =>
		own.data.suspects.some((suspect) => suspect.number === entry.number && suspect.enabledAt === entry.enabledAt);

	const active = own.data.active;
	const activityActive = active?.members.some(({ entry }) => activityWaiting.has(entry.number)) ?? false;
	if (activityActive) {
		await own.abandon();
		again = true;
	}
	if (active && !activityActive) {
		const gone = active.members.filter((member) => !standing(member));
		if (gone.length > 0) {
			// A member ended: a person disarmed it, a writer pushed, it closed, it was ejected, or another session holds
			// it, which leaves it armed for when the hold clears. The rest build again without it.
			await own.abandon();
			for (const { entry } of gone) {
				// Ejected above, which showed why.
				if (own.ended.has(entry.number)) continue;
				own.lines.push(`left ${entry.number}`);
				await own.show(entry.number, entry.head, {
					status: "completed",
					conclusion: "neutral",
					title: "Left the queue",
					summary: held.has(entry.number)
						? "A hold keeps this pull request: another session's hold label, or an unsettled `AFK (unsure)` decision that /quest-back settles."
						: "The pick ended while it was building.",
				});
			}
			again = true;
		} else if (plan.base.sha !== active.base) {
			// The base moved: build again on the new base, at no cost to any member.
			await own.abandon();
			own.lines.push(`rebuilding ${numbers(active.members)} on ${plan.base.sha}`);
		} else {
			// Capture the REST digest before checking authoritative GraphQL status so any check completion after this
			// read is detected on the very next lightweight poll.
			probeDigest = await commitChecksDigest(
				github,
				repository,
				active.tip,
				required.some((need) => need.app === null),
			);
			const status = await own.status(required);
			const url = status.runs.map((run) => string(run.html_url)).at(0);
			if (status.failing.length > 0) {
				const jobs = await failingJobs(github, own.name, status.runs, false);
				await own.fail(
					"failed_checks",
					jobs,
					`Failing required checks: ${status.failing.join(", ")}.`,
					requiredCheckFailures(status.failing, jobs),
				);
				probeDigest = undefined;
				again ||= own.data.active === undefined;
			} else if (status.pending.length > 0) {
				const pushes = active.lost?.pushes ?? 0;
				// No workflow run and no required check reporting: GitHub Actions never saw the push. External CI
				// reports a required status, so it never counts as lost.
				const silent = status.runs.length === 0 && !status.reported;
				if (!silent && active.lost?.stalled) {
					// A run came after all: it gets its full timeout from now.
					active.started = new Date(deps.now()).toISOString();
					own.transition({ type: "lost_recovered", pushes });
					own.save();
					own.lines.push(`recovered ${numbers(active.members)}`);
				}
				const elapsed = deps.now() - Date.parse(active.started);
				const lost = lostPushDecision(silent, elapsed, LOST_PUSH_GRACE * 60_000, pushes, LOST_PUSH_RETRIES);
				const branch = candidateBranch(base);
				if (lost === "retry") {
					// GitHub Actions dropped the push: push it again with a fresh date, which fires a new push event,
					// with a full timeout, at no cost to any member.
					await own.clear(branch);
					own.lines.push(`repushing ${numbers(active.members)} ${pushes + 1}`);
					own.transition({ type: "lost_push", pushes: pushes + 1 });
					await own.publish(own.recommit(active));
					probeDigest = undefined;
				} else if (lost === "stall") {
					// No run to time out, so nothing for the watcher: hold the candidate and say why.
					const detail = `GitHub Actions created no workflow run for \`${branch}\` at ${active.tip} after ${pushes + 1} pushes, each given ${LOST_PUSH_GRACE} minutes.`;
					if (!active.lost?.stalled) {
						deps.warn(`queue stalled on ${numbers(active.members)}: ${detail}`);
						own.transition({ type: "lost_push", pushes, stalled: true });
						own.save();
						own.lines.push(`stalled ${numbers(active.members)}`);
					}
					for (const { entry } of active.members)
						await own.show(entry.number, entry.head, {
							status: "in_progress",
							title: "Stalled: no workflow run",
							summary: `${detail} The queue holds this pull request until a run starts or the pick ends; check GitHub Actions' status and the queue workflow's triggers.`,
						});
				} else if (!silent && elapsed >= queue.timeout * 60_000) {
					await own.fail("checks_timed_out", await failingJobs(github, own.name, status.runs, true));
					probeDigest = undefined;
					again ||= own.data.active === undefined;
				} else {
					const waits = `, waiting on ${status.pending.map((name) => `\`${name}\``).join(", ")}`;
					const bisecting = active.members.every(({ entry }) => suspected(entry));
					for (const { entry } of active.members)
						await own.show(entry.number, entry.head, building(base, active, bisecting, waits, url));
				}
			} else {
				await own.land(plan.resolvesThreads);
				again = true;
			}
		}
	}

	// After a landing, the next candidate waits for the next pass, which reads the base it moved to.
	queue.stop?.throwIfAborted();
	const eligible = ({ number }: Entry) => !held.has(number) && !own.ended.has(number) && !activityWaiting.has(number);
	if (!own.data.active && !own.settled) {
		const next = nextPicks(plan.queue.filter(eligible), own.data.suspects);
		own.data.suspects = next.suspects.map(({ number, enabledAt }) => ({ number, enabledAt }));
		own.save();
		const picks = singletons(next.picks, (entry) => isRelease(entry) || own.syncs.has(entry.number));
		if (picks.length > 0) {
			const candidate = await own.assemble(plan, picks);
			if (candidate) await own.publish(candidate);
			else again = true;
		}
	}

	// A landing moved the base, so the next pass checks the rest against the one it reads.
	if (!own.settled) {
		const building = new Set(own.data.active?.members.map(({ entry }) => entry.number));
		const unbuilt = plan.queue.filter((entry) => !building.has(entry.number) && eligible(entry));
		await own.preflight(plan, [
			...unbuilt.map((entry) => ({ entry, pending: [], approval: false })),
			...plan.waiting.filter(({ entry }) => !activityWaiting.has(entry.number)),
		]);
	}

	const open = new Set<number>();
	const current = own.data.active;
	const members = new Set(current?.members.map(({ entry }) => entry.number));
	const picks = plan.queue.filter(eligible);
	queue.report?.snapshot(
		picks.map(({ number, enabledAt }) => ({
			number,
			pick: enabledAt,
			testing: members.has(number),
			started: members.has(number) ? current?.started : undefined,
		})),
	);
	const waiting = picks.filter(({ number }) => !members.has(number));
	for (const entry of plan.queue) {
		queue.stop?.throwIfAborted();
		if (own.ended.has(entry.number)) continue;
		open.add(entry.number);
		if (activityWaiting.has(entry.number)) {
			await own.show(entry.number, entry.head, {
				status: "queued",
				title: "Waiting",
				summary: `${activityWaitingDetail(entry)}.`,
			});
			continue;
		}
		if (members.has(entry.number)) {
			if (own.lines.some((line) => line.startsWith("building ")))
				await own.show(
					entry.number,
					entry.head,
					building(
						base,
						current!,
						current!.members.every((member) => suspected(member.entry)),
						"",
					),
				);
			continue;
		}
		const ahead = waiting.indexOf(entry);
		await own.show(
			entry.number,
			entry.head,
			held.has(entry.number)
				? {
						status: "queued",
						title: "Held",
						summary:
							"A hold keeps this pull request (another session's hold label, or an unsettled `AFK (unsure)` decision that /quest-back settles); it keeps its place until the hold clears.",
					}
				: suspected(entry)
					? {
							status: "queued",
							title: "Bisecting",
							summary: `A batch holding this pull request failed on ${base}; the queue builds its suspects in halves until one fails alone, which it drops.`,
						}
					: {
							status: "queued",
							title: `Position ${ahead + 1} of ${waiting.length}`,
							summary: `The queue builds ${own.methodOf(entry) === "merge" ? `this pull request alone as a merge commit on ${base}` : `up to ${queue.batch} pull request${queue.batch === 1 ? "" : "s"} at a time squashed onto ${base}`}, in the order they were picked; ${ahead} ahead of this one.`,
						},
		);
	}
	// A pick waiting on its own required checks or an approval shows what, so the wait is never silent.
	for (const { entry, pending, approval } of plan.waiting) {
		queue.stop?.throwIfAborted();
		if (own.ended.has(entry.number)) continue;
		open.add(entry.number);
		if (activityWaiting.has(entry.number)) {
			await own.show(entry.number, entry.head, {
				status: "queued",
				title: "Waiting",
				summary: `${activityWaitingDetail(entry)}.`,
			});
			continue;
		}
		const waits = [
			...pending.map((name) => `the required check or workflow \`${name}\` to pass`),
			...(approval ? [`an approving review, which ${base} requires`] : []),
		];
		await own.show(entry.number, entry.head, {
			status: "queued",
			title: "Waiting",
			summary: `It keeps its place and joins the queue once nothing is left to wait for: ${waits.join(", ")}.`,
		});
	}
	queue.stop?.throwIfAborted();
	const fixedLines = await advanceRemovals(own.name, plan.base, state, queue, deps, {
		kind: "own",
		method: queue.method,
	});
	own.lines.push(...fixedLines);
	for (const line of fixedLines) if (line.startsWith("requeued ")) open.add(Number(line.split(" ")[1]));
	await own.leave(open, "The pick ended: its auto-merge was disabled, or it closed.");
	if (!current && !own.settled && fixedLines.some((line) => line.startsWith("requeued "))) again = true;
	const checkStatuses = required.some((need) => need.app === null);
	const activeBuild: ActiveBuild | undefined =
		!again && current && !current.lost?.stalled
			? {
					commit: current.tip,
					checkStatuses,
					digest: probeDigest ?? (await commitChecksDigest(github, repository, current.tip, checkStatuses)),
				}
			: undefined;
	const passState: PassState = again ? "immediate" : activeBuild !== undefined ? "active" : "idle";
	return { lines: own.lines, state: passState, ...(activeBuild ? { activeBuild } : {}) };
}

/**
 * Leave the own queue once the base has GitHub's merge queue: finish a drop or a landing a restart interrupted, give
 * up the candidate in progress, and complete every queue check. A pass that finds no own queue state does nothing.
 */
export async function leaveOwnQueue(
	repository: Repository,
	base: string,
	queue: OwnQueue,
	deps: GitHubDependencies,
): Promise<string[]> {
	if (!existsSync(statePath(queue.state)) && !existsSync(shownPath(queue.state))) return [];
	const github = new GitHub(deps);
	const app = account(string(object((await github.graphql("query { viewer { login } }", {})).viewer).login));
	const own = new Queue(repository, base, queue, deps, app);
	queue.stop?.throwIfAborted();
	own.deliverLandings();
	if (own.data.ejection) await own.finishEjection(true);
	if (own.data.drop) await own.finishDrop();
	if (own.data.active?.landing) await own.resume();
	if (own.data.active) await own.abandon();
	queue.stop?.throwIfAborted();
	await own.closeSuperseded();
	own.data.suspects = [];
	own.save();
	await own.leave(new Set(), `${base} lands through GitHub's merge queue now.`);
	rmSync(shownPath(queue.state), { force: true });
	// What its landings supersede or have yet to report outlasts the queue, until each is done or given up.
	return own.data.superseding?.length || own.data.unreported ? own.lines : [...own.lines, "left the own queue"];
}
