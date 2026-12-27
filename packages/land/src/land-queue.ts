// The watcher's own batch-and-bisect queue, for a base without GitHub's merge queue, such as a private repository
// on GitHub Team: squash up to `--batch-size` picks in pick order onto the base as one candidate, build it in the
// repository's queue workflow, fast-forward the base to it once it passes, and bisect a failed candidate in halves
// until one pick fails alone.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contains } from "@kixel-ai/quest-cli/pr/land";
import { holds, isQuest } from "@kixel-ai/quest-core/doc";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { landedComment } from "@kixel-ai/quest-github/claims";
import {
	array,
	branchProtectionRules,
	GitHub,
	type GitHubDependencies,
	link,
	type ObjectValue,
	object,
	type RequiredCheck,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { LAND_CHECK, QUEUE_CHECK, type Reason } from "@kixel-ai/quest-github/land";
import { pathProtected } from "@kixel-ai/quest-github/review-trust";
import { readSignals } from "@kixel-ai/quest-github/signals";
import type { QueueEvent, QueueFailure } from "@kixel-ai/quest-protocol/queue";
import {
	BACK_SYNC,
	BOT,
	baseRemote,
	type CandidateCheck,
	carriedFrom,
	causedByRefusal,
	type Ejection,
	type Entry,
	eject,
	ejection,
	failedReview,
	isHeld,
	type LandMethod,
	MergeWorktree,
	type Plan,
	PROMOTION,
	pickBlockers,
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
import { git, pinBase, tryGit } from "./land-git";
import { deleteRef, push, pushForbidden, remoteHead } from "./land-head";
import { carriedBy, post, quoted } from "./land-publish";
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
import { repoBranches } from "./land-watch-red";

/** The part of Bun used to inspect GitHub workflow YAML. */
declare const Bun: { YAML: { parse(text: string): unknown } };

/** Whether a pick is a release-plz release PR, which lands alone so GitHub ties its release commit to it alone. */
const isRelease = ({ branch }: Entry) => branch.startsWith("release-plz-") || branch.startsWith("release-plz/");

/** Every result once all of `work` has ended, so nothing is still running when the first failure is thrown. */
async function settled<T>(work: Promise<T>[]): Promise<T[]> {
	await Promise.allSettled(work);
	return Promise.all(work);
}

/** Cut picks at the first that lands alone: a leading one by itself, otherwise the picks ahead of it. */
const singletons = (picks: Entry[], alone: (entry: Entry) => boolean): Entry[] => {
	const first = picks.findIndex(alone);
	return first === -1 ? picks : picks.slice(0, Math.max(first, 1));
};

/** Where a base's builds are pushed, outside the reserved `quest/` namespace, for the queue workflow to build. */
const queuePrefix = (base: string) => `quest-queue/${base}/`;

/** The one branch every candidate on `base` is pushed to. */
export const candidateBranch = (base: string) => `${queuePrefix(base)}candidate`;
/** The optional second branch used by parallel bisection. */
export const candidateBBranch = (base: string) => `${queuePrefix(base)}candidate-b`;

/**
 * Whether a workflow in `commit` literally opts into the second bisection branch.
 * Wildcards are deliberately ignored because older queue runners reject `candidate-b`.
 */
export function supportsParallelBisection(root: string, commit: string, base: string): boolean {
	const wanted = `quest-queue/${base}/candidate-b`;
	const files = git(root, ["ls-tree", "-r", "--name-only", commit, "--", ".github/workflows"])
		.split("\n")
		.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path));
	for (const path of files) {
		const shown = tryGit(root, ["show", `${commit}:${path}`]);
		if (shown.status !== 0) continue;
		if (workflowPushBranches(shown.stdout).includes(wanted)) return true;
	}
	return false;
}

/** Read only `on.push.branches` from a workflow, keeping wildcard branches out of the opt-in. */
function workflowPushBranches(source: string): string[] {
	try {
		const root = Bun.YAML.parse(source) as Record<string, unknown>;
		const on = root.on ?? root.true;
		const push = on && typeof on === "object" && !Array.isArray(on) ? (on as Record<string, unknown>).push : undefined;
		const branches =
			push && typeof push === "object" && !Array.isArray(push) ? (push as Record<string, unknown>).branches : undefined;
		return branches === undefined ? [] : [branches].flat().map(String);
	} catch {
		return [];
	}
}

/** Minutes a pushed candidate may show no workflow run before the queue counts its push as lost. */
export const LOST_PUSH_GRACE = 5;
/** Times the queue pushes a candidate again after GitHub Actions lost its push, before reporting a stall. */
export const LOST_PUSH_RETRIES = 2;

/** How long an unchanged candidate-b ruleset verdict may serve before the queue revalidates it. */
export const CANDIDATE_B_PROTECTION_TTL = 15 * 60_000;

/**
 * Times GitHub may refuse to put a moved head branch back, each at least {@link IDLE_DELAY} after the last counted one,
 * before the queue ejects its PR and lands the others.
 */
export const RESTORE_ATTEMPTS = 3;

/** What the own queue needs beyond the API: the daemon's private repository, its pushes, and its reads. */
export interface OwnQueue extends Recovery {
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
	/** Required check contexts on the watched base explicitly classified as candidate-only for pick admission. */
	candidateChecks?: readonly CandidateCheck[];
	/** Whether this process has pruned the queue branches an earlier one left behind. */
	pruned?: boolean;
	/** Each unbuilt pick's `arming head base` this process last checked, so it checks and logs once for each. */
	triaged?: Map<number, string>;
	/**
	 * Whether each queued pick's head, at `base head`, changes a protected path, which those two commits fix, and whether
	 * a review covered it when this process last asked, so an idle pass asks GitHub nothing.
	 */
	reviewed?: Map<number, { key: string; protects: boolean; covered: boolean }>;
	/** Unresolved candidate-check warnings emitted on the last pass, so unchanged misconfigurations log once. */
	warnedChecks?: Set<string>;
	/** The active ruleset verdict for candidate-b, retained across idle passes. */
	candidateBProtection?: { branch: string; base: string; checkedAt: number; protected: boolean };
	/** Candidate-b branches warned as unprotected in this process. */
	candidateBProtectionWarnings?: Set<string>;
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
	/** Record progress before the fast-forward, so a restart can finish the landing. */
	landing?: Landing;
}

/** A landing in progress: the PRs told so far, and the head branches moved to their landed commits ahead of the base. */
interface Landing {
	settled: number[];
	/**
	 * Same-repository head branches recorded before their push to the member's landed commit, as GitHub marks a PR
	 * merged only when the base push brings in the head it already has. Restored, by lease, if the base never moves.
	 */
	heads: Head[];
}

/** A PR's head branch the landing moves from the tested head to its landed commit. */
interface Head {
	number: number;
	ref: string;
	from: string;
	to: string;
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

/** A pick of the last failed candidate that holds more than one, which no later build has cleared. */
interface Suspect {
	number: number;
	enabledAt: string;
}

/** Everything the own queue keeps across passes. */
interface QueueState {
	active?: Candidate;
	/** The optional `candidate-b` half while a failed batch is bisected in parallel. */
	secondary?: Candidate;
	/**
	 * In pick order, those not yet landed or dropped. The bisection's tree stays implicit: the next candidate is their
	 * first half, less any pick that conflicts with those ahead of it.
	 */
	suspects: Suspect[];
	drop?: Drop;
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
	if (!Array.isArray(data.suspects)) throw older(path);
	const candidates = [data.active, data.secondary].filter(
		(candidate): candidate is Candidate => candidate !== undefined,
	);
	if (
		candidates.some(
			(active) =>
				!active.members.every(
					({ closes, method }) => Array.isArray(closes) && (method === "squash" || method === "merge"),
				) ||
				(active.landing && !Array.isArray(active.landing.heads)),
		)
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
	/** The tips of all candidates in a parallel bisection, including {@link commit}. */
	commits?: readonly string[];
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
	const commits = active.commits ?? [active.commit];
	const currentCandidates = [current.active, current.secondary].filter(
		(candidate): candidate is Candidate => candidate !== undefined,
	);
	if (
		current.drop ||
		currentCandidates.length !== commits.length ||
		currentCandidates.some((candidate, index) => candidate.tip !== commits[index] || candidate.landing)
	)
		return true;
	const hash = createHash("sha256");
	for (const commit of commits) {
		hash.update(commit);
		hash.update("\0");
		hash.update(await commitChecksDigest(new GitHub(deps), repository, commit, active.checkStatuses));
		hash.update("\0");
	}
	const digest = hash.digest("hex");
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

/** The pass's GitHub, its repository's name, the App's login, and the queue's own settings. */
class Queue {
	readonly github: GitHub;
	readonly name: string;
	readonly remote: string;
	readonly lines: string[] = [];
	/** The PRs this pass dropped, landed, or ejected, which its plan may still list as picks. */
	readonly ended = new Set<number>();
	/** The sync PRs this pass found in a squash queue, which land as merge commits. */
	readonly syncs = new Set<number>();
	/**
	 * Whether this pass landed a candidate, which moves the base the next one needs, or gave one up at its landing, so
	 * the next one waits for the next pass's fresh read of the picks.
	 */
	settled = false;
	data: QueueState;
	private shown: Record<number, Shown>;
	/** The slot whose candidate landing helpers are currently operating on. */
	private slot: "active" | "secondary" = "active";
	/** The branch for {@link slot}; secondary is the only slot that uses `candidate-b`. */
	private branch: string;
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
		this.branch = candidateBranch(base);
		const path = shownPath(queue.state);
		this.shown = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<number, Shown>) : {};
		this.data = readState(queue.state);
	}

	/** How `entry` lands: as the queue does, except that a sync PR lands as a merge commit. */
	methodOf(entry: Entry): LandMethod {
		return this.syncs.has(entry.number) ? "merge" : this.queue.method;
	}

	private candidate(): Candidate | undefined {
		return this.data[this.slot];
	}

	private branchOf(slot: "active" | "secondary"): string {
		return slot === "active" ? candidateBranch(this.base) : candidateBBranch(this.base);
	}

	async inSlot<T>(slot: "active" | "secondary", work: () => Promise<T>): Promise<T> {
		const previousSlot = this.slot;
		const previousBranch = this.branch;
		this.slot = slot;
		this.branch = this.branchOf(slot);
		try {
			return await work();
		} finally {
			this.slot = previousSlot;
			this.branch = previousBranch;
		}
	}

	/**
	 * Whether `entry` is a sync PR a squash queue lands as a merge commit, which a squash would sever from its branch's
	 * history: from this repository's own sync branch, as the live `pull` shows it, into the branch the base's own
	 * `quest.toml` names. A string says why the base cannot take that merge commit.
	 */
	async sync(plan: Plan, entry: Entry, pull: ObjectValue): Promise<boolean | string> {
		if (this.queue.method === "merge" || entry.repository === null || isFork(pull, this.name)) return false;
		const branch = string(pull.headRefName);
		if (branch !== PROMOTION && branch !== BACK_SYNC) return false;
		const { root, read } = this.queue;
		const { sha } = plan.base;
		if (tryGit(root, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0)
			await read(root, ["fetch", "--quiet", "--no-tags", this.remote, sha]);
		pinBase(root, plan.base.ref, sha);
		const branches = repoBranches(root, sha);
		if (branches === null) return `${this.base}'s quest.toml at ${sha} does not name its merge and stable branches`;
		if (this.base !== (branch === PROMOTION ? branches.stable : branches.merge)) return false;
		return plan.mergeRefusal ?? true;
	}

	save(): void {
		const { active, secondary, drop, suspects, superseding = [], unreported = [] } = this.data;
		const path = statePath(this.queue.state);
		if (active || secondary || drop || suspects.length > 0 || superseding.length > 0 || unreported.length > 0)
			save(path, this.data, true);
		else for (const file of [path, `${path}.prev`]) rmSync(file, { force: true });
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
		await deleteRef(this.queue.root, this.remote, ref, sha, this.queue.token);
	}

	/** Give up the selected candidate at no cost to its members: its runs and branch go, and the queue forgets it. */
	async abandon(): Promise<void> {
		await this.clear(this.branch);
		this.data[this.slot] = undefined;
		this.save();
	}

	/**
	 * Clear the queue branches of this base that no candidate holds, as a daemon that crashed between a push and its
	 * record, or an older daemon's per-PR builds, leave them, cancelling their runs so none holds the queue runner.
	 */
	async prune(keep?: string | readonly string[]): Promise<void> {
		const prefix = `refs/heads/${queuePrefix(this.base)}`;
		const listing = await this.queue.read(this.queue.root, ["ls-remote", this.remote, `${prefix}*`]);
		const keeps = new Set(typeof keep === "string" ? [keep] : (keep ?? []));
		for (const line of listing.split("\n").filter(Boolean)) {
			const ref = line.split("\t")[1];
			if (ref.startsWith(prefix) && !keeps.has(ref.slice("refs/heads/".length)))
				await this.clear(ref.slice("refs/heads/".length));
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
					const paths = git(root, ["ls-tree", "-r", "-z", "--name-only", merged.tree, "--", "quest"])
						.split("\0")
						.filter(isQuest);
					for (const path of paths) emptied.delete(path);
					if ([...emptied].some((readme) => paths.some((path) => holds(readme, path)))) break;
				}
				for (const readme of merged.emptied) emptied.add(readme);
				const { pick, author } = await this.pickOf(entry);
				const closes = await this.closing(entry);
				const notes =
					(merged.pruned.length
						? `\n\nDropped links to quests the base finished from ${merged.pruned.join(", ")}.`
						: "") +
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

	/** Eject `item` from the queue. */
	async disarm(plan: Plan, item: Ejection): Promise<void> {
		// An ejection ends a paused pick, which any arm would otherwise continue.
		const paused = requeuedHeads(this.queue.state, item.number);
		if (paused?.paused) endPick(this.queue.state, item.number, paused.pick);
		if (!(await eject(this.github, plan, item))) return;
		this.lines.push(`ejected ${item.number} ${item.reason}`);
	}

	/** Eject `entry` for `reason` and show `summary` on its queue check. */
	async refuse(plan: Plan, entry: Entry, reason: Reason, detail: string, summary = detail): Promise<void> {
		await this.disarm(plan, ejection(entry, reason, detail));
		this.ended.add(entry.number);
		await this.show(entry.number, entry.head, {
			status: "completed",
			conclusion: "failure",
			title: "Removed from the queue",
			summary,
		});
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
			if (triaged.get(entry.number) === key(entry)) continue;
			const pull = await this.livePick(entry);
			if (pull === null) continue;
			const caused = causedByRefusal(pull);
			if (caused !== null) {
				await this.refuse(plan, entry, "caused_by", caused);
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

	/** Push `candidate` to a queue branch for its workflow, and record it in the selected slot. */
	async publish(candidate: Candidate, slot: "active" | "secondary" = "active"): Promise<void> {
		const { root, read, token } = this.queue;
		const branch = this.branchOf(slot);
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
		this.data[slot] = candidate;
		this.save();
		this.lines.push(`building ${numbers(candidate.members)} ${candidate.tip}`);
	}

	/** Publish both halves of a parallel bisection together, so neither waits for the other branch's push. */
	async publishPair(primary: Candidate, secondary: Candidate): Promise<void> {
		const before = this.lines.length;
		await settled([this.publish(primary, "active"), this.publish(secondary, "secondary")]);
		// The pushes are concurrent, but queue output follows pick order so callers and persisted progress remain stable.
		const produced = this.lines.splice(before);
		const ordered = [primary, secondary].map(({ members, tip }) => `building ${numbers(members)} ${tip}`);
		this.lines.push(
			...ordered.filter((line) => produced.includes(line)),
			...produced.filter((line) => !ordered.includes(line)),
		);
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
		preserve: Member[] = [],
		queueFailures: QueueFailure[] = [],
	): Promise<void> {
		const active = this.candidate()!;
		if (active.members.length === 1) {
			const suspects = new Map(this.data.suspects.map((suspect) => [suspect.number, suspect]));
			for (const { entry } of preserve)
				suspects.set(entry.number, { number: entry.number, enabledAt: entry.enabledAt });
			this.data.suspects = [...suspects.values()];
			await this.clear(this.branch);
			this.data[this.slot] = undefined;
			const [{ entry, pick }] = active.members;
			return this.drop(entry, pick, active.base, reason, jobs, detail, queueFailures);
		}
		this.data.suspects = [...active.members, ...preserve].map(({ entry }) => ({
			number: entry.number,
			enabledAt: entry.enabledAt,
		}));
		if (
			reason === "failed_checks" &&
			!active.infraRetried &&
			(runnerFailure(jobs) || runnerShutdown(jobs) || transientInfraFailure(jobs))
		) {
			await this.clear(this.branch);
			this.lines.push(`retrying ${numbers(active.members)}`);
			return this.publish({ ...this.recommit(active), infraRetried: true, lost: undefined }, this.slot);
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
		const active = this.candidate()!;
		// Actions may wait for quota. Revalidate the picks after that wait, before moving any head, their reviews included:
		// the commit a head moves to has none, so the verdict on the tested head carries to it.
		for (const member of active.members) {
			const [stands, unreviewed] = await Promise.all([
				this.standsAt(member, member.entry.approved, resolvesThreads),
				this.unreviewed(member.entry, active.base, true),
			]);
			if (!stands || unreviewed !== null) return this.giveUp(member.entry);
		}
		active.landing = { settled: [], heads: [] };
		this.save();
		// At once, so a writer has the least time to push under the landing. One that throws leaves the landing recorded,
		// and the next pass puts the heads back.
		const moved = await settled(active.members.map((member) => this.moveHead(member)));
		const refused = active.members.find((_, index) => !moved[index]);
		if (refused) return this.giveUp(refused.entry);
		// GitHub must show each moved head before the base push, or it never marks the PR merged.
		const { heads } = active.landing;
		const landing = active.members.filter(({ entry }) => heads.some((head) => head.number === entry.number));
		const shows = await settled(landing.map(({ entry, commit }) => this.shows(entry, commit)));
		const lagging = landing.find((_, index) => !shows[index]);
		if (lagging) return this.giveUp(lagging.entry);
		// Then revalidate them all again just before it, as one may have been closed or pushed to while the heads moved.
		for (const member of active.members) {
			const moved = active.landing.heads.find((head) => head.number === member.entry.number);
			if (!(await this.standsAt(member, moved?.to ?? member.entry.approved, resolvesThreads)))
				return this.giveUp(member.entry);
		}
		const { root, read, token } = this.queue;
		const touches = touchesWorkflows(root, active.base, active.tip);
		const pushed = await push(this.github, root, {
			remote: this.remote,
			from: active.base,
			to: active.tip,
			ref: `refs/heads/${this.base}`,
			workflows: touches,
			token,
		});
		if (pushed.status !== 0 && !(await this.reached())) {
			await this.restoreHeads();
			active.landing = undefined;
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
			if (pull.state !== "OPEN" || ![entry.approved, head].includes(shown)) return shown === head;
			if (shown === head && object(object(array(object(pull.commits).nodes)[0]).commit).oid === head) return true;
			if (attempt >= SETTLE_RETRIES) return false;
			await this.github.pause(500 * 2 ** attempt);
		}
	}

	/**
	 * Whether `member` may still land with GitHub showing its PR at `head`: open, armed by the same request, with no
	 * changes requested, no failed review, unanswered signal, or, when the base `resolvesThreads`, unresolved thread,
	 * unheld, cleared, linking the issues its commit closes, and, landing as a merge commit in a squash queue, still from
	 * the sync branch it was built from.
	 */
	async standsAt({ entry, closes, method }: Member, head: string, resolvesThreads: boolean): Promise<boolean> {
		const pull = await readPull(this.github, entry.id);
		const request = pull.autoMergeRequest == null ? null : object(pull.autoMergeRequest);
		if (
			pull.state !== "OPEN" ||
			request === null ||
			string(request.enabledAt) !== entry.enabledAt ||
			string(pull.headRefOid) !== head ||
			pickBlockers(pull, { unreviewed: failedReview(pull, entry.approved) }).length > 0 ||
			(method !== this.queue.method && (isFork(pull, this.name) || pull.headRefName !== entry.branch))
		)
			return false;
		// A moved head's own commit is newer than any comment it left unanswered, so it carries the pick's.
		const carried = carriedFrom(
			head,
			entry.approved,
			entry.enabledAt,
			carriedBy(this.queue.state, entry.number, entry.approved),
		);
		const [held, threads, uncleared, closing] = await Promise.all([
			readSignals(this.github, this.repository, [entry.number], carried && new Map([[entry.number, carried]])),
			resolvesThreads ? unresolved(this.github, entry.id) : 0,
			// The PR body may have changed since this pass's check, and a contributor's lands only as its pass read it.
			this.uncleared(entry),
			this.closing(entry),
		]);
		const read = held.get(entry.number)!;
		return (
			read.head === head &&
			threads === 0 &&
			pickBlockers(pull, { signals: read.signals, uncleared }).length === 0 &&
			// The issues it closes are in its commit, so a change since gives the candidate up for one that names them.
			closing.join("\n") === closes.join("\n")
		);
	}

	/**
	 * Give the active candidate up at its landing for `entry`, which no longer stands, putting back any head it moved;
	 * the next pass's checks eject a pick that no longer qualifies, and rebuild the rest.
	 */
	async giveUp(entry: Entry): Promise<void> {
		const active = this.candidate()!;
		if (active.landing) {
			await this.restoreHeads();
			active.landing = undefined;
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
		const landing = this.candidate()!.landing!;
		const head: Head = { number: entry.number, ref, from: entry.approved, to: commit };
		// Recorded first, so a restart before the base moves restores a branch whose push's answer was lost.
		landing.heads.push(head);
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
		landing.heads = landing.heads.filter((other) => other !== head);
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
		const landing = this.candidate()!.landing!;
		let failure: Error | undefined;
		for (const head of [...landing.heads]) {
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
		for (const head of landing.heads) {
			const id = this.candidate()!.members.find(({ entry }) => entry.number === head.number)!.entry.id;
			const stale = async () => {
				const pull = await readPull(this.github, id);
				return pull.state === "OPEN" && string(pull.headRefOid) === head.to;
			};
			for (let attempt = 0; await stale(); attempt++) {
				if (attempt >= SETTLE_RETRIES) throw new Error(`GitHub still shows #${head.number} at ${head.to}`);
				await this.github.pause(500 * 2 ** attempt);
			}
		}
		landing.heads = [];
		this.save();
	}

	/**
	 * Stop restoring `head`, whose branch GitHub will not let the queue move back: end its pick, say on its PR how to
	 * restore it, alert, and leave it out of the landing. Without its pick the candidate is given up, so the others build
	 * again. Each step is safe to repeat after a restart.
	 */
	private async quarantine(head: Head, refusal: string): Promise<void> {
		const { number, ref, from, to } = head;
		const { entry } = this.candidate()!.members.find((member) => member.entry.number === number)!;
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
				"head_moved",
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
		this.ended.add(number);
		const landing = this.candidate()!.landing!;
		landing.heads = landing.heads.filter((other) => other !== head);
		this.save();
		this.lines.push(`ejected ${number} head_moved`);
	}

	/** Whether the base holds the active candidate's tip, as after a fast-forward whose answer was lost. */
	async reached(): Promise<boolean> {
		const { root, read } = this.queue;
		await read(root, ["fetch", "--quiet", "--no-tags", this.remote, this.base]);
		const base = git(root, ["rev-parse", "FETCH_HEAD"]);
		pinBase(root, this.base, base);
		return contains(root, this.candidate()!.tip, base);
	}

	/**
	 * Finish a landing a restart or a failed request interrupted: settle it once the base holds the tip, or forget it
	 * when the fast-forward never happened, restoring any head branch it moved, for this pass to land or rebuild the
	 * candidate as it stands.
	 */
	async resume(): Promise<void> {
		if (await this.reached()) return this.settle();
		await this.restoreHeads();
		this.candidate()!.landing = undefined;
		this.save();
	}

	/** Tell GitHub each member of the landed candidate landed, then forget the candidate and clear its branch. */
	async settle(): Promise<void> {
		const active = this.candidate()!;
		const landing = active.landing!;
		for (const member of active.members) {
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
			landing.settled.push(number);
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
			await deleteRef(root, this.remote, ref, expected, token);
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
	 * Why `entry`'s pinned head on commit `base` changes a protected path without a passing review, as
	 * {@link unreviewedHead} says; null when it may land. A review that covered it holds until a landing asks `again`.
	 */
	async unreviewed({ number, approved }: Entry, base: string, again = false): Promise<string | null> {
		this.queue.reviewed ??= new Map();
		const { reviewed, root, state, read } = this.queue;
		const key = `${base} ${approved}`;
		const pr = { ...this.repository, number, base: this.base };
		let known = reviewed.get(number);
		if (known?.key !== key) {
			const protects = (await pathProtected(this.github, { ...pr, base }, approved)) !== null;
			known = { key, protects, covered: false };
			reviewed.set(number, known);
		}
		if (!known.protects || (known.covered && !again)) return null;
		// A regeneration is proven by replaying it, which needs the head here, before any candidate fetched it.
		if (tryGit(root, ["cat-file", "-e", `${approved}^{commit}`]).status !== 0)
			await read(root, ["fetch", "--quiet", "--no-tags", this.remote, approved]);
		const why = await unreviewedHead(this.github, pr, approved, state, root);
		known.covered = why === null;
		return why;
	}

	/** Where a candidate's required checks stand on its tip, and the runs on its queue branch. */
	async status(required: RequiredCheck[], candidate = this.candidate(), branch = this.branch) {
		if (!candidate) throw new Error("cannot read status without an active candidate");
		const commit = candidate.tip;
		const checks = await requiredChecks(this.github, this.repository, commit, required);
		const runs = (
			await listed(this.github, `/repos/${this.name}/actions/runs?head_sha=${commit}&per_page=100`, "workflow_runs")
		).filter((run) => run.head_branch === branch);
		return { ...checks, runs };
	}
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
	own.deliverLandings();
	let again = false;
	let probeDigest: string | undefined;
	if (own.data.drop) {
		await own.finishDrop();
		again = true;
	}
	if (!queue.pruned) {
		await own.prune([
			...(own.data.active ? [candidateBranch(base)] : []),
			...(own.data.secondary ? [candidateBBranch(base)] : []),
		]);
		queue.pruned = true;
	}
	if (own.data.active?.landing) {
		await own.resume();
		again = true;
	}
	if (own.data.secondary?.landing) {
		await own.inSlot("secondary", async () => own.resume());
		again = true;
	}
	await own.closeSuperseded();
	// Before the queue is read, so a request a push left stale is replaced rather than ejected as `head_moved`.
	if (queue.dependabot) own.lines.push(...(await queue.dependabot.pass(deps)));

	const seenWarnings = new Set<string>();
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
			candidateChecks: queue.candidateChecks,
		},
	);
	queue.warnedChecks = seenWarnings;
	const required = plan.required;
	if (required.length === 0)
		throw new Error(
			`${own.name}'s ${base} requires no check besides ${LAND_CHECK}, so the queue has no build result to wait for`,
		);
	if (tryGit(queue.root, ["cat-file", "-e", `${plan.base.sha}^{commit}`]).status !== 0)
		await queue.read(queue.root, ["fetch", "--quiet", "--no-tags", own.remote, plan.base.sha]);
	const parallelOptIn = supportsParallelBisection(queue.root, plan.base.sha, base);
	let parallelBisection = false;
	const existingParallelBisection = own.data.secondary !== undefined;
	if (parallelOptIn) {
		const branch = candidateBBranch(base);
		const now = deps.now();
		const cached = queue.candidateBProtection;
		const fresh =
			cached?.branch === branch &&
			cached.base === plan.base.sha &&
			now >= cached.checkedAt &&
			now - cached.checkedAt < CANDIDATE_B_PROTECTION_TTL;
		let protectedBranch: boolean;
		if (fresh) protectedBranch = cached.protected;
		else {
			const rules = await branchProtectionRules(github, repository, branch);
			protectedBranch = rules.some((rule) => string(rule.type) === "creation" || GUARDED_RULES.has(string(rule.type)));
			queue.candidateBProtection = { branch, base: plan.base.sha, checkedAt: now, protected: protectedBranch };
		}
		parallelBisection = protectedBranch;
		if (!protectedBranch) {
			queue.candidateBProtectionWarnings ??= new Set();
			if (!queue.candidateBProtectionWarnings.has(branch)) {
				queue.candidateBProtectionWarnings.add(branch);
				deps.warn(
					`quest land: ${branch} has no active ruleset protection; staying serial until a guarding rule is added`,
				);
			}
		}
	}
	if (existingParallelBisection && !parallelBisection) {
		// A ruleset can disappear while both halves are in flight. Give up both refs before the
		// next build so an unprotected candidate-b is never republished.
		const members = [...(own.data.active?.members ?? []), ...(own.data.secondary?.members ?? [])];
		const suspects = new Map(own.data.suspects.map((suspect) => [suspect.number, suspect]));
		for (const { entry } of members) suspects.set(entry.number, { number: entry.number, enabledAt: entry.enabledAt });
		own.data.suspects = [...suspects.values()];
		if (own.data.active) await own.inSlot("active", () => own.abandon());
		if (own.data.secondary) await own.inSlot("secondary", () => own.abandon());
	}
	for (const item of plan.eject) await own.disarm(plan, item);
	for (const number of queue.reviewed?.keys() ?? [])
		if (!plan.queue.some((entry) => entry.number === number)) queue.reviewed!.delete(number);
	const held = new Set<number>();
	for (const entry of plan.queue) {
		if (own.ended.has(entry.number)) continue;
		const pull = await readPull(github, entry.id);
		if (isHeld(pull)) {
			held.add(entry.number);
			continue;
		}
		const fork = queue.refuseForks && isFork(pull, own.name);
		const caused = fork ? null : causedByRefusal(pull);
		const failed = fork || caused !== null ? null : failedReview(pull, entry.approved);
		// A contributor's head builds on the runner, so it waits for a security pass of it and its PR body as they are now.
		const refused = fork || caused !== null || failed !== null;
		const uncleared = refused ? null : await own.uncleared(entry);
		// Judging a regeneration may fetch and replay the head, so an uncleared one is refused first.
		const unreviewed = refused || uncleared !== null ? failed : await own.unreviewed(entry, plan.base.sha);
		let reason: Reason = fork
			? "fork_head"
			: caused !== null
				? "caused_by"
				: unreviewed !== null
					? "unreviewed"
					: "security_pass";
		let detail = fork ? "fork pull requests cannot use the private runner" : (caused ?? unreviewed ?? uncleared);
		if (detail === null) {
			const sync = await own.sync(plan, entry, pull);
			if (sync === true) own.syncs.add(entry.number);
			if (typeof sync !== "string") continue;
			reason = "merge_refused";
			detail = `it syncs release branches, so it lands only as a merge commit, but ${sync}`;
		}
		await own.refuse(plan, entry, reason, detail, fork ? "Fork pull requests cannot use the private runner." : detail);
	}
	/** The live pick `member` was tested as, unless it ended or is held. */
	const standing = ({ entry }: Member) =>
		plan.queue.find(
			(item) =>
				item.number === entry.number &&
				item.enabledAt === entry.enabledAt &&
				item.approved === entry.approved &&
				!own.ended.has(item.number) &&
				!held.has(item.number),
		);
	const suspected = (entry: Entry) =>
		own.data.suspects.some((suspect) => suspect.number === entry.number && suspect.enabledAt === entry.enabledAt);
	/** Rebuild the first half of a failed parallel slot in that slot while the other half remains in flight. */
	const splitFailed = async (slot: "active" | "secondary", candidate: Candidate): Promise<boolean> => {
		if (candidate.members.length <= 1 || own.data[slot] !== undefined) return false;
		const midpoint = Math.ceil(candidate.members.length / 2);
		const next = await own.assemble(
			plan,
			candidate.members.slice(0, midpoint).map(({ entry }) => entry),
		);
		if (!next) {
			again = true;
			return true;
		}
		await own.publish(next, slot);
		return true;
	};
	const outsideSuspects = (members: Member[]) => {
		const occupied = new Set(members.map(({ entry }) => entry.number));
		return own.data.suspects.filter(({ number }) => !occupied.has(number));
	};
	const mergeSuspects = (extra: Suspect[]) => {
		const suspects = new Map(own.data.suspects.map((suspect) => [suspect.number, suspect]));
		for (const suspect of extra) suspects.set(suspect.number, suspect);
		own.data.suspects = [...suspects.values()];
		own.save();
	};
	/** Apply the serial queue's lost-push and timeout policy to one parallel slot. */
	const pendingSlot = async (
		slot: "active" | "secondary",
		candidate: Candidate,
		status: Awaited<ReturnType<Queue["status"]>>,
	): Promise<"wait" | "failed"> => {
		const pushes = candidate.lost?.pushes ?? 0;
		const silent = status.runs.length === 0 && !status.reported;
		if (!silent && candidate.lost?.stalled) {
			candidate.started = new Date(deps.now()).toISOString();
			candidate.lost = { pushes, stalled: false };
			own.save();
			own.lines.push(`recovered ${numbers(candidate.members)}`);
		}
		const elapsed = deps.now() - Date.parse(candidate.started);
		const lost = silent && elapsed >= LOST_PUSH_GRACE * 60_000;
		if (lost && pushes < LOST_PUSH_RETRIES) {
			await own.inSlot(slot, async () => {
				await own.abandon();
				own.lines.push(`repushing ${numbers(candidate.members)} ${pushes + 1}`);
				await own.publish({ ...own.recommit(candidate), lost: { pushes: pushes + 1, stalled: false } }, slot);
			});
			return "wait";
		}
		if (lost) {
			const branch = slot === "active" ? candidateBranch(base) : candidateBBranch(base);
			const detail = `GitHub Actions created no workflow run for \`${branch}\` at ${candidate.tip} after ${pushes + 1} pushes, each given ${LOST_PUSH_GRACE} minutes.`;
			if (!candidate.lost?.stalled) {
				deps.warn(`queue stalled on ${numbers(candidate.members)}: ${detail}`);
				candidate.lost = { pushes, stalled: true };
				own.save();
				own.lines.push(`stalled ${numbers(candidate.members)}`);
			}
			for (const { entry } of candidate.members)
				await own.show(entry.number, entry.head, {
					status: "in_progress",
					title: "Stalled: no workflow run",
					summary: `${detail} The queue holds this pull request until a run starts or the pick ends; check GitHub Actions' status and the queue workflow's triggers.`,
				});
			return "wait";
		}
		if (!silent && elapsed >= queue.timeout * 60_000) {
			const jobs = await failingJobs(github, own.name, status.runs, true);
			const preserve = slot === "active" ? (own.data.secondary?.members ?? []) : (own.data.active?.members ?? []);
			const outside = outsideSuspects([...candidate.members, ...preserve]);
			await own.inSlot(slot, async () => own.fail("checks_timed_out", jobs, "", preserve));
			mergeSuspects(outside);
			return (await splitFailed(slot, candidate)) ? "wait" : "failed";
		}
		const waits = `, waiting on ${status.pending.map((name) => `\`${name}\``).join(", ")}`;
		for (const { entry } of candidate.members)
			await own.show(
				entry.number,
				entry.head,
				building(base, candidate, true, waits, status.runs.map((run) => string(run.html_url)).at(0)),
			);
		return "wait";
	};

	const active = own.data.active;
	const secondary = own.data.secondary;
	if (active && secondary) {
		const allMembers = [...active.members, ...secondary.members];
		if (active.base !== plan.base.sha || secondary.base !== plan.base.sha) {
			const suspects = new Map(own.data.suspects.map((suspect) => [suspect.number, suspect]));
			for (const { entry } of allMembers)
				suspects.set(entry.number, { number: entry.number, enabledAt: entry.enabledAt });
			own.data.suspects = [...suspects.values()];
			await own.inSlot("active", () => own.abandon());
			await own.inSlot("secondary", () => own.abandon());
			own.lines.push(`rebuilding ${numbers(allMembers)} on ${plan.base.sha}`);
			again = true;
		} else {
			const gone = allMembers.filter((member) => !standing(member));
			if (gone.length > 0) {
				await own.inSlot("active", () => own.abandon());
				await own.inSlot("secondary", () => own.abandon());
				for (const { entry } of gone) {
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
			} else {
				const [primaryStatus, secondaryStatus] = await Promise.all([
					own.status(required, active, candidateBranch(base)),
					own.status(required, secondary, candidateBBranch(base)),
				]);
				const primaryWait =
					primaryStatus.failing.length === 0 && primaryStatus.pending.length > 0
						? await pendingSlot("active", active, primaryStatus)
						: undefined;
				const secondaryWait =
					secondaryStatus.failing.length === 0 && secondaryStatus.pending.length > 0
						? await pendingSlot("secondary", secondary, secondaryStatus)
						: undefined;
				const primaryFailedStatus = primaryStatus.failing.length > 0;
				const secondaryFailedStatus = secondaryStatus.failing.length > 0;
				const primaryPassed = !primaryFailedStatus && primaryStatus.pending.length === 0;
				const secondaryPassed = !secondaryFailedStatus && secondaryStatus.pending.length === 0;
				if ((primaryWait === "wait" || primaryWait === "failed") && secondaryPassed) {
					await own.inSlot("secondary", () => own.land(plan.resolvesThreads));
					again = true;
				} else if ((secondaryWait === "wait" || secondaryWait === "failed") && primaryPassed) {
					await own.inSlot("active", () => own.land(plan.resolvesThreads));
					again = true;
				} else if (primaryWait === "failed" || secondaryWait === "failed") {
					// The timed-out half has already been settled by pendingSlot. Re-read the remaining slot next pass.
					again = true;
				} else if (
					(primaryWait === "wait" && !secondaryFailedStatus) ||
					(secondaryWait === "wait" && !primaryFailedStatus)
				) {
					// A lost push, a stalled run, or an ordinary pending check keeps the unfinished half in place.
				} else {
					const primaryFailed = primaryFailedStatus;
					const secondaryFailed = secondaryFailedStatus;
					const primaryDone = primaryFailed || primaryStatus.pending.length === 0;
					const secondaryDone = secondaryFailed || secondaryStatus.pending.length === 0;
					if (primaryFailed && secondaryFailed) {
						const failed = [
							{ slot: "active" as const, candidate: active, status: primaryStatus },
							{ slot: "secondary" as const, candidate: secondary, status: secondaryStatus },
						];
						const outside = outsideSuspects(failed.flatMap(({ candidate }) => candidate.members));
						own.data.suspects = failed
							.flatMap(({ candidate }) => candidate.members)
							.map(({ entry }) => ({
								number: entry.number,
								enabledAt: entry.enabledAt,
							}));
						const jobs = new Map<"active" | "secondary", (FailedJob & { log: string })[]>();
						for (const { slot, status } of failed)
							jobs.set(slot, await failingJobs(github, own.name, status.runs, false));
						const retried = new Set<"active" | "secondary">();
						for (const { slot, candidate } of failed.filter(({ candidate }) => candidate.members.length > 1)) {
							const failedJobs = jobs.get(slot)!;
							if (
								!candidate.infraRetried &&
								(runnerFailure(failedJobs) || runnerShutdown(failedJobs) || transientInfraFailure(failedJobs))
							) {
								await own.inSlot(slot, async () =>
									own.fail(
										"failed_checks",
										failedJobs,
										"",
										failed.find(({ slot: other }) => other !== slot)!.candidate.members,
									),
								);
								retried.add(slot);
							}
						}
						for (const { slot } of failed.filter(({ candidate }) => candidate.members.length === 1)) {
							const failedJobs = jobs.get(slot)!;
							await own.inSlot(slot, async () =>
								own.fail(
									"failed_checks",
									failedJobs,
									`Failing required checks on a one-pick candidate: ${failed.find(({ slot: other }) => other === slot)!.status.failing.join(", ")}.`,
									failed.find(({ slot: other }) => other !== slot)!.candidate.members,
									requiredCheckFailures(failed.find(({ slot: other }) => other === slot)!.status.failing, failedJobs),
								),
							);
						}
						mergeSuspects(outside);
						const split = failed.filter(({ slot, candidate }) => candidate.members.length > 1 && !retried.has(slot));
						const halves = split.map(({ slot, candidate }) => {
							const midpoint = Math.ceil(candidate.members.length / 2);
							return { slot, picks: candidate.members.slice(0, midpoint).map(({ entry }) => entry) };
						});
						for (const { slot } of split) await own.inSlot(slot, () => own.abandon());
						if (split.length > 0)
							own.lines.push(`bisecting ${numbers(active.members)} and ${numbers(secondary.members)}`);
						const candidates: { slot: "active" | "secondary"; candidate: Candidate }[] = [];
						for (const { slot, picks } of halves) {
							if (picks.length === 0) continue;
							const candidate = await own.assemble(plan, picks);
							if (candidate) candidates.push({ slot, candidate });
						}
						if (candidates.length === 2) await own.publishPair(candidates[0]!.candidate, candidates[1]!.candidate);
						else if (candidates.length === 1) await own.publish(candidates[0]!.candidate, candidates[0]!.slot);
						else if (split.length > 0) again = true;
					} else if (primaryFailed !== secondaryFailed && (!primaryDone || !secondaryDone)) {
						const failedSlot = primaryFailed ? "active" : "secondary";
						const failedStatus = primaryFailed ? primaryStatus : secondaryStatus;
						const failedCandidate = primaryFailed ? active : secondary;
						const outside = outsideSuspects([...active.members, ...secondary.members]);
						const jobs = await failingJobs(github, own.name, failedStatus.runs, false);
						await own.inSlot(failedSlot, async () =>
							own.fail(
								"failed_checks",
								jobs,
								`Failing required checks: ${failedStatus.failing.join(", ")}.`,
								(primaryFailed ? secondary : active).members,
								requiredCheckFailures(failedStatus.failing, jobs),
							),
						);
						mergeSuspects(outside);
						await splitFailed(failedSlot, failedCandidate);
						again = true;
					} else if (primaryFailed !== secondaryFailed && primaryDone && secondaryDone) {
						const failedSlot = primaryFailed ? "active" : "secondary";
						const passingSlot = primaryFailed ? "secondary" : "active";
						const failedStatus = primaryFailed ? primaryStatus : secondaryStatus;
						const outside = outsideSuspects([...active.members, ...secondary.members]);
						const jobs = await failingJobs(github, own.name, failedStatus.runs, false);
						await own.inSlot(failedSlot, async () =>
							own.fail(
								"failed_checks",
								jobs,
								`Failing required checks: ${failedStatus.failing.join(", ")}.`,
								(primaryFailed ? secondary : active).members,
								requiredCheckFailures(failedStatus.failing, jobs),
							),
						);
						mergeSuspects(outside);
						await own.inSlot(passingSlot, () => own.land(plan.resolvesThreads));
						again = true;
					} else if (!primaryFailed && !secondaryFailed && primaryDone && secondaryDone) {
						// The two halves passed independently. Land the primary, then rebuild the other half on the new base.
						await own.inSlot("secondary", () => own.abandon());
						await own.land(plan.resolvesThreads);
						again = true;
					}
				}
			}
		}
	} else if (active) {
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
					[],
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
					active.lost = { pushes, stalled: false };
					own.save();
					own.lines.push(`recovered ${numbers(active.members)}`);
				}
				const elapsed = deps.now() - Date.parse(active.started);
				const lost = silent && elapsed >= LOST_PUSH_GRACE * 60_000;
				const branch = candidateBranch(base);
				if (lost && pushes < LOST_PUSH_RETRIES) {
					// GitHub Actions dropped the push: push it again with a fresh date, which fires a new push event,
					// with a full timeout, at no cost to any member.
					await own.clear(branch);
					own.lines.push(`repushing ${numbers(active.members)} ${pushes + 1}`);
					await own.publish({ ...own.recommit(active), lost: { pushes: pushes + 1, stalled: false } });
					probeDigest = undefined;
				} else if (lost) {
					// No run to time out, so nothing for the watcher: hold the candidate and say why.
					const detail = `GitHub Actions created no workflow run for \`${branch}\` at ${active.tip} after ${pushes + 1} pushes, each given ${LOST_PUSH_GRACE} minutes.`;
					if (!active.lost?.stalled) {
						deps.warn(`queue stalled on ${numbers(active.members)}: ${detail}`);
						active.lost = { pushes, stalled: true };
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
	} else if (secondary) {
		const gone = secondary.members.filter((member) => !standing(member));
		if (gone.length > 0) {
			await own.inSlot("secondary", () => own.abandon());
			for (const { entry } of gone) {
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
		} else if (plan.base.sha !== secondary.base) {
			const suspects = new Map(own.data.suspects.map((suspect) => [suspect.number, suspect]));
			for (const { entry } of secondary.members)
				suspects.set(entry.number, { number: entry.number, enabledAt: entry.enabledAt });
			own.data.suspects = [...suspects.values()];
			await own.inSlot("secondary", () => own.abandon());
			own.lines.push(`rebuilding ${numbers(secondary.members)} on ${plan.base.sha}`);
			again = true;
		} else {
			const status = await own.status(required, secondary, candidateBBranch(base));
			if (status.failing.length > 0) {
				const jobs = await failingJobs(github, own.name, status.runs, false);
				await own.inSlot("secondary", async () =>
					own.fail(
						"failed_checks",
						jobs,
						`Failing required checks: ${status.failing.join(", ")}.`,
						[],
						requiredCheckFailures(status.failing, jobs),
					),
				);
				again ||= own.data.secondary === undefined;
			} else if (status.pending.length > 0) {
				again ||= (await pendingSlot("secondary", secondary, status)) === "failed";
			} else {
				await own.inSlot("secondary", () => own.land(plan.resolvesThreads));
				again = true;
			}
		}
	}

	// After a landing, the next candidate waits for the next pass, which reads the base it moved to.
	if (!own.data.active && !own.data.secondary && !own.settled) {
		const eligible = plan.queue.filter((entry) => !held.has(entry.number) && !own.ended.has(entry.number));
		own.data.suspects = eligible
			.filter(suspected)
			.map((entry) => ({ number: entry.number, enabledAt: entry.enabledAt }));
		own.save();
		// Suspects build first, in halves, and the other picks wait for them.
		const suspects = eligible.filter(suspected);
		const picks = singletons(
			suspects.length > 0 ? suspects.slice(0, Math.ceil(suspects.length / 2)) : eligible,
			(entry) => isRelease(entry) || own.syncs.has(entry.number),
		);
		if (parallelBisection && suspects.length > 1) {
			const midpoint = Math.ceil(suspects.length / 2);
			const [left, right] = [suspects.slice(0, midpoint), suspects.slice(midpoint)];
			const primary = await own.assemble(plan, left);
			const secondary = await own.assemble(plan, right);
			if (primary && secondary) await own.publishPair(primary, secondary);
			else if (primary) await own.publish(primary);
			else if (secondary) await own.publish(secondary);
			else again = true;
		} else if (picks.length > 0) {
			const candidate = await own.assemble(plan, picks);
			if (candidate) await own.publish(candidate);
			else again = true;
		}
	}

	// A landing moved the base, so the next pass checks the rest against the one it reads.
	if (!own.settled) {
		const building = new Set(own.data.active?.members.map(({ entry }) => entry.number));
		const unbuilt = plan.queue.filter(
			({ number }) => !building.has(number) && !held.has(number) && !own.ended.has(number),
		);
		await own.preflight(plan, [
			...unbuilt.map((entry) => ({ entry, pending: [], approval: false })),
			...(plan.waiting ?? []),
		]);
	}

	const open = new Set<number>();
	const current = own.data.active;
	const secondaryCurrent = own.data.secondary;
	const currentCandidates = [current, secondaryCurrent].filter(
		(candidate): candidate is Candidate => candidate !== undefined,
	);
	const currentCandidate = currentCandidates[0];
	const members = new Set(currentCandidates.flatMap((candidate) => candidate.members.map(({ entry }) => entry.number)));
	queue.report?.snapshot(
		plan.queue
			.filter((entry) => !held.has(entry.number) && !own.ended.has(entry.number))
			.map(({ number, enabledAt }) => ({
				number,
				pick: enabledAt,
				testing: members.has(number),
				started: currentCandidates.find((candidate) => candidate.members.some(({ entry }) => entry.number === number))
					?.started,
			})),
	);
	const waiting = plan.queue.filter(
		(entry) => !held.has(entry.number) && !own.ended.has(entry.number) && !members.has(entry.number),
	);
	for (const entry of plan.queue) {
		if (own.ended.has(entry.number)) continue;
		open.add(entry.number);
		if (members.has(entry.number)) {
			const candidate = currentCandidates.find((item) =>
				item.members.some(({ entry: member }) => member.number === entry.number),
			);
			if (candidate && own.lines.some((line) => line.startsWith("building ")))
				await own.show(
					entry.number,
					entry.head,
					building(
						base,
						candidate,
						candidate.members.every((member) => suspected(member.entry)),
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
	for (const { entry, pending, approval } of plan.waiting ?? []) {
		if (own.ended.has(entry.number)) continue;
		open.add(entry.number);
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
	const fixedLines = await advanceRemovals(own.name, plan.base, state, queue, deps, {
		kind: "own",
		method: queue.method,
	});
	own.lines.push(...fixedLines);
	for (const line of fixedLines) if (line.startsWith("requeued ")) open.add(Number(line.split(" ")[1]));
	await own.leave(open, "The pick ended: its auto-merge was disabled, or it closed.");
	if (!current && !own.settled && fixedLines.some((line) => line.startsWith("requeued "))) again = true;
	const checkStatuses = required.some((need) => need.app === null);
	let activeBuild: ActiveBuild | undefined;
	if (!again && currentCandidate && !currentCandidate.lost?.stalled && !secondaryCurrent?.lost?.stalled) {
		const commits = currentCandidates.map((candidate) => candidate.tip);
		const hash = createHash("sha256");
		for (const [index, commit] of commits.entries()) {
			hash.update(commit);
			hash.update("\0");
			hash.update(
				index === 0 && probeDigest !== undefined
					? probeDigest
					: await commitChecksDigest(github, repository, commit, checkStatuses),
			);
			hash.update("\0");
		}
		activeBuild = {
			commit: currentCandidate.tip,
			...(commits.length > 1 ? { commits } : {}),
			checkStatuses,
			digest: hash.digest("hex"),
		};
	}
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
	own.deliverLandings();
	if (own.data.drop) await own.finishDrop();
	if (own.data.active?.landing) await own.resume();
	if (own.data.active) await own.abandon();
	if (own.data.secondary?.landing) await own.inSlot("secondary", async () => own.resume());
	if (own.data.secondary) await own.inSlot("secondary", async () => own.abandon());
	await own.closeSuperseded();
	own.data.suspects = [];
	own.save();
	await own.leave(new Set(), `${base} lands through GitHub's merge queue now.`);
	rmSync(shownPath(queue.state), { force: true });
	// What its landings supersede or have yet to report outlasts the queue, until each is done or given up.
	return own.data.superseding?.length || own.data.unreported ? own.lines : [...own.lines, "left the own queue"];
}
