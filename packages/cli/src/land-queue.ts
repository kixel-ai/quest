// The watcher's own queue for a base without GitHub's merge queue. Test a stack of picks
// in parallel and land their tested trees in order.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	GitHub,
	type GitHubDependencies,
	object,
	type ObjectValue,
	type RequiredCheck,
	requirements,
	string,
} from "@kixel-ai/quest-core/github/client";
import type { Repository } from "@kixel-ai/quest-core/core";
import {
	baseRemote,
	causedByRefusal,
	eject,
	ejection,
	type Ejection,
	type Entry,
	git,
	isHeld,
	type LandMethod,
	mergeBase,
	type Plan,
	readPull,
	type RemoteRead,
	requiredChecks,
	tryGit,
	unclearedPick,
} from "./land";
import { LAND_CHECK } from "@kixel-ai/quest-core/github/land";
import { post } from "./land-fixer";
import { gitAuthentication } from "./land-git";
import {
	finishFallback,
	forgetHeads,
	landedCommit,
	landFallback,
	mergePinned,
	prepareHead,
	push,
	remoteHead,
	resolvePreparedQueue,
	touchesWorkflows,
} from "./land-head";
import {
	account,
	AFTER,
	because,
	type FailedJob,
	failingJobs,
	jobBlocks,
	jobsSection,
	listed,
	login,
	type QueuePick,
	type Removal,
	removalLog,
} from "./land-watch";
import { excerpt, save } from "./land-daemon";
import { advanceFixes, endPick, type FixContext, readRemoval, requeuedHeads, runnerFailure } from "./land-watch-fix";

/** The check run each pick in the own queue carries, showing its place; informational, never a required context. */
export const QUEUE_CHECK = "quest queue";

/** Where a base's builds are pushed, outside the reserved `quest/` namespace, for the queue workflow to build. */
const queuePrefix = (base: string) => `quest-queue/${base}/`;

/** The branch PR `number`'s build on `base` is pushed to. */
export const queueBranch = (base: string, number: number) => `${queuePrefix(base)}${number}`;

/** Minutes a pushed build may show no workflow run before the queue counts its push as lost. */
export const LOST_PUSH_GRACE = 5;
/** Times the queue pushes a build again after GitHub Actions lost its push, before reporting a stall. */
export const LOST_PUSH_RETRIES = 2;

/** What the own queue needs beyond the API: the daemon's private repository, its pushes, and its reads. */
export interface OwnQueue {
	report?: import("./land-events").QueueReporter;
	root: string;
	state: string;
	method: LandMethod;
	/** Minutes a build may run before it is dropped as timed out. */
	timeout: number;
	/** Maximum builds in flight. */
	concurrency: number;
	token: (workflows: boolean) => Promise<string>;
	read: RemoteRead;
	/** Eject picks whose head is outside the repository before their build is pushed, for a private queue runner. */
	refuseForks?: boolean;
	/** Whether this process has pruned the queue branches an earlier one left behind. */
	pruned?: boolean;
}

type DropReason = "failed_checks" | "checks_timed_out" | "merge_conflict";

/** The pick under test, in `queue.json`, from its build's start until it lands, is dropped, or leaves the queue. */
interface Build {
	/** The pick as the queue resolved it when the build started; `approved` is the head under test. */
	entry: Entry;
	/** The pick it belongs to, which a drop hands the fixer. */
	pick: QueuePick;
	/** The effective base, updated when a speculative parent lands. */
	base: string;
	parentNumber?: number;
	branch: string;
	/** The base merged into the pick, as pushed to `branch`; absent for a conflict. */
	test?: { commit: string; tree: string };
	started: string;
	/**
	 * Pushes of this build GitHub Actions started no workflow run for, which the queue pushed again
	 * apart from the pick's attempts; `stalled` once it stopped retrying and reported the stall.
	 */
	lost?: { pushes: number; stalled: boolean };
	/** A drop being recorded, so a restart finishes it: the fixer's removal, and the PR's comment and its jobs. */
	drop?: { removal: Removal; comment: string; blocks: string[] };
}

/** What a PR's queue check shows. */
type View = {
	status: "queued" | "in_progress" | "completed";
	conclusion?: "success" | "failure" | "neutral";
	title: string;
	summary: string;
	url?: string;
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

const buildPath = (state: string) => join(state, "queue.json");
const shownPath = (state: string) => join(state, "queue-checks.json");

function readBuilds(state: string): Build[] {
	const path = buildPath(state);
	return existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")) as { builds?: Build[] }).builds ?? []) : [];
}

/** One pass of the own queue, and the PRs it changed. `again` asks for the next pass at once, as after a landing. */
interface Pass {
	lines: string[];
	again: boolean;
}

/** The pass's GitHub, its repository's name, the App's login, and the queue's own settings. */
class Queue {
	readonly github: GitHub;
	readonly name: string;
	readonly remote: string;
	readonly lines: string[] = [];
	/** The PRs this pass dropped or tried to land, which its plan may still list as picks. */
	readonly ended = new Set<number>();
	readonly builds: Build[];
	/** Invalidated picks stay armed and return to the queue without a removal. */
	readonly restacking = new Set<number>();
	private shown: Record<number, Shown>;

	constructor(
		readonly repository: Repository,
		readonly base: string,
		readonly queue: OwnQueue,
		readonly deps: GitHubDependencies,
		readonly app: string,
		readonly fixing: boolean,
	) {
		this.github = new GitHub(deps);
		this.name = `${repository.owner}/${repository.repo}`;
		this.remote = baseRemote({ repository: this.name });
		this.builds = readBuilds(queue.state);
		const path = shownPath(queue.state);
		this.shown = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<number, Shown>) : {};
	}

	/**
	 * Show `view` on PR `number`'s head `head`, writing only a change, and a new check run once one completed. Queue events
	 * name `candidate`, the head the queue tested, which its own base merge before landing replaces as the PR's head.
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
		// A head the PR left, as for the queue's own base merge before it lands, keeps no unfinished check.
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
		const state =
			view.status === "queued"
				? "queued"
				: view.status === "in_progress"
					? "testing"
					: view.conclusion === "success"
						? "landed"
						: "dropped";
		this.queue.report?.(number, candidate, state, state === "dropped" ? view.summary : undefined);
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

	/** Cancel every unfinished run on a build's branch, and delete the branch. */
	async clear(branch: string): Promise<void> {
		const runs = await listed(
			this.github,
			`/repos/${this.name}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
			"workflow_runs",
		);
		for (const run of runs.filter((item) => item.status !== "completed"))
			await this.github.request(`/repos/${this.name}/actions/runs/${Number(run.id)}/cancel`, {
				method: "POST",
				allow: [409],
			});
		await this.delete(`refs/heads/${branch}`);
	}

	/** Delete `ref` from the repository, leased to the commit it holds now, if it exists. */
	async delete(ref: string): Promise<void> {
		const sha = await remoteHead(this.queue.root, this.remote, ref, this.queue.read);
		if (sha === null) return;
		const deleted = tryGit(
			this.queue.root,
			["push", "--quiet", this.remote, `:${ref}`, `--force-with-lease=${ref}:${sha}`],
			{
				env: gitAuthentication(await this.queue.token(false)),
			},
		);
		if (deleted.status !== 0) throw new Error(`deleting ${ref} failed: ${deleted.stderr.trim()}`);
	}

	saveBuilds(): void {
		save(buildPath(this.queue.state), { builds: this.builds });
	}

	/** Forget an invalid suffix before cancelling its branches, so a restart cannot promote it. */
	async discard(index: number): Promise<void> {
		if (index >= this.builds.length) return;
		const discarded = this.builds.splice(index);
		this.saveBuilds();
		// If cleanup fails, the next pass prunes the unrecorded branches before starting any more builds.
		const wasPruned = this.queue.pruned;
		this.queue.pruned = false;
		for (const build of discarded.reverse()) {
			await this.clear(build.branch);
			this.restacking.add(build.entry.number);
		}
		this.queue.pruned = wasPruned;
	}

	/** Settle the first build and promote its child only after a verified landing. */
	async end(build: Build, view?: View, head = build.entry.head, landed?: string): Promise<void> {
		if (!landed) await this.discard(1);
		await this.clear(build.branch);
		if (view) await this.show(build.entry.number, head, view, build.entry.approved);
		this.builds.shift();
		const next = this.builds[0];
		if (next && landed) {
			// The child stacked on this build's test commit. The landing verified the same tree.
			next.base = landed;
			delete next.parentNumber;
		}
		this.saveBuilds();
	}

	/**
	 * Clear the queue branches of this base that no build holds, as a daemon that crashed between a push
	 * and its record leaves them, cancelling their runs so none holds the queue runner.
	 */
	async prune(): Promise<void> {
		const keep = new Set(this.builds.map((build) => `refs/heads/${build.branch}`));
		const prefix = `refs/heads/${queuePrefix(this.base)}`;
		const listing = await this.queue.read(this.queue.root, ["ls-remote", this.remote, `${prefix}*`]);
		for (const line of listing.split("\n").filter(Boolean)) {
			const ref = line.split("\t")[1];
			if (ref.startsWith(prefix) && !keep.has(ref)) await this.clear(ref.slice("refs/heads/".length));
		}
	}

	/**
	 * The pick an armed PR belongs to: its arm, unless the App armed a head the watcher put back in the
	 * queue for a pick still going, which that arm continues; once an `unreviewed` handback paused the
	 * pick, anyone's arm of such a head continues it.
	 */
	async pickOf(entry: Entry): Promise<QueuePick> {
		const data = await this.github.graphql(
			"query($id: ID!) { node(id: $id) { ... on PullRequest { autoMergeRequest { enabledAt enabledBy { login } } } } }",
			{ id: entry.id },
		);
		const request = object(data.node).autoMergeRequest;
		const by = request == null ? "" : login(object(request).enabledBy);
		const own = requeuedHeads(this.queue.state, entry.number);
		if (
			own &&
			(account(by) === this.app || own.paused !== undefined) &&
			own.heads.includes(entry.approved) &&
			entry.enabledAt > own.pick
		)
			return { by, at: own.pick };
		return { by, at: entry.enabledAt };
	}

	/**
	 * Stack a pick on the preceding candidate, or the real base. A conflict with an unlanded
	 * parent waits for that parent to resolve before it can be attributed to the pick.
	 */
	async start(plan: Plan, entry: Entry, lost?: Build["lost"]): Promise<Build | undefined> {
		const { root, read, token } = this.queue;
		const parent = this.builds.at(-1);
		const build: Build = {
			entry,
			pick: await this.pickOf(entry),
			base: parent?.test?.commit ?? plan.base.sha,
			...(parent ? { parentNumber: parent.entry.number } : {}),
			branch: queueBranch(this.base, entry.number),
			started: "",
			...(lost ? { lost } : {}),
		};
		await read(root, [
			"fetch",
			"--quiet",
			"--no-tags",
			this.remote,
			...(!parent ? [build.base] : []),
			entry.approved,
		]);
		const merged = mergeBase(root, entry.approved, build.base);
		if ("reason" in merged) {
			if (parent) return undefined;
			this.builds.push(build);
			await this.drop(build, "merge_conflict", [], merged.detail);
			return undefined;
		}
		const ref = `refs/heads/${build.branch}`;
		// A branch an earlier build of this PR left behind, as before a crash, is replaced.
		const lease = (await remoteHead(root, this.remote, ref, read)) ?? "";
		const workflows = git(root, ["diff", "--name-only", build.base, merged.head, "--", ".github/workflows"]) !== "";
		const pushed = await push(this.github, root, {
			remote: this.remote,
			from: entry.approved,
			to: merged.head,
			ref,
			lease,
			token: (more) => token(more || workflows),
		});
		if (pushed.status !== 0) throw new Error(`pushing ${build.branch} failed: ${pushed.stderr.trim()}`);
		build.test = { commit: merged.head, tree: merged.tree };
		// The timeout and the lost-push grace count from the push, not from a slow fetch and merge.
		build.started = new Date(this.deps.now()).toISOString();
		this.builds.push(build);
		this.saveBuilds();
		this.lines.push(`building ${entry.number} ${merged.head}`);
		return build;
	}

	/**
	 * Drop `build`'s pick, as GitHub's queue removes a PR: record it for the land fixer, disarm its
	 * auto-merge, and say why on the PR. The drop is recorded first, so a restart finishes it.
	 */
	async drop(build: Build, reason: DropReason, jobs: (FailedJob & { log: string })[], detail = ""): Promise<void> {
		const at = new Date(this.deps.now()).toISOString();
		const { entry } = build;
		const number = entry.number;
		const head = entry.head;
		const log = removalLog(
			this.queue.state,
			number,
			at,
			`The queue removed ${entry.url} at ${head} for ${reason}, on ${this.base} at ${build.base}.${detail ? `\n\n${detail}` : ""}`,
			jobs,
		);
		const fixed: Entry = { ...entry, enabledAt: build.pick.at, approved: head };
		const runner = reason === "merge_conflict" ? undefined : runnerFailure(jobs);
		const removal: Removal = {
			event: `queue ${number} ${at}`,
			at,
			number,
			url: entry.url,
			reason,
			actor: this.app,
			head,
			current: head,
			pick: build.pick,
			verdict: "fix",
			jobs: jobs.map(({ log: _, ...job }) => job),
			log,
			...(runner ? { runner } : {}),
			failure: {
				plan: { repository: this.name, base: { ref: this.base, sha: build.base }, queue: [fixed], eject: [] },
				reason: reason === "merge_conflict" ? "merge_conflict" : "failed_checks",
			},
		};
		const blocks = jobBlocks(jobs);
		const missing =
			jobs.length === 0 && reason !== "merge_conflict"
				? "\n\nThe watcher found no failing job in the queue build's runs."
				: "";
		const comment = `quest land watch: the queue removed this pull request at ${head} because ${because(reason, this.app, this.base, "queue")} (\`${reason}\`).${AFTER.fix(head, this.fixing, runner)}${missing}`;
		build.drop = { removal, comment, blocks };
		this.ended.add(number);
		this.saveBuilds();
		await this.finishDrop(build);
	}

	/** Finish recording `build`'s drop; each step is safe to repeat after a restart. */
	async finishDrop(build: Build): Promise<void> {
		const { removal, comment, blocks } = build.drop!;
		const number = removal.number;
		// A newer removal's record, as one the fixer took since, stays.
		if ((readRemoval(this.queue.state, number)?.at ?? "") <= removal.at)
			save(join(this.queue.state, `removal-${number}.json`), removal);
		const pull = await readPull(this.github, build.entry.id);
		const request = pull.autoMergeRequest == null ? null : object(pull.autoMergeRequest);
		if (pull.state === "OPEN" && request !== null && string(request.enabledAt) === build.entry.enabledAt)
			await this.github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id: build.entry.id },
			);
		await post(
			this.github,
			{ repository: this.name },
			{ number, enabledAt: removal.pick.at },
			comment,
			`removed ${removal.event}`,
			"quest land watch",
			undefined,
			(room) => jobsSection(blocks, room),
		);
		await this.end(build, {
			status: "completed",
			conclusion: "failure",
			title: "Removed from the queue",
			summary: `The queue removed this pull request for \`${removal.reason}\`; its comment says what happens next.`,
		});
		this.lines.push(`removed ${number} ${removal.reason}`);
	}

	/**
	 * Land `build`'s passing pick: lease-push the base merge to
	 * the PR, merge it with GitHub's merge API pinned to that head, and verify the landed tree is the tested
	 * one, or fast-forward the base to the tested commit when the PR's branch refuses the push.
	 */
	async land(build: Build, plan: Plan, entry: Entry): Promise<void> {
		const { root, state, method, token, read } = this.queue;
		const number = entry.number;
		this.ended.add(number);
		const test = build.test!;
		// The PR body may have changed since this pass's check, and a contributor's lands only as its pass read it.
		const uncleared = await this.uncleared(entry);
		if (uncleared !== null) return this.refused(build, plan, entry, "security_pass", uncleared);
		const prepared = await prepareHead(root, state, plan, entry, build.base, test.tree, this.deps, token, read);
		if ("fallback" in prepared) {
			// The tested tree, landed onto the tested base as GitHub's merge API would.
			const parents = method === "merge" ? [build.base, entry.approved] : [build.base];
			const commit = git(root, ["commit-tree", test.tree, ...parents.flatMap((parent) => ["-p", parent])], {
				input: `${entry.title} (#${number})`,
			});
			const done = await landFallback(root, state, plan, entry, commit, build.base, this.deps, token, read);
			return this.fallen(build, done);
		}
		if ("reason" in prepared) {
			// A squash landing can change merge ancestry even when its tree matches. If
			// recomputing on the real base gives a different result, test that result.
			if (prepared.reason === "tree_mismatch" && git(root, ["rev-parse", `${test.commit}^2`]) !== build.base) {
				this.lines.push(`rebuilding ${number} on ${build.base}`);
				return this.end(build);
			}
			return this.refused(build, plan, entry, prepared.reason, prepared.detail);
		}
		const merge = new GitHub({
			...this.deps,
			token: await token(touchesWorkflows(root, build.base, test.commit, build.base, prepared.head)),
		});
		if ((await remoteHead(root, this.remote, `refs/heads/${this.base}`, read)) !== build.base)
			return this.end(build);
		const result = await mergePinned(merge, `/repos/${this.name}/pulls/${number}`, {
			method,
			head: prepared.head,
			previous: entry.head,
			pick: entry,
		});
		if (result === null) {
			// GitHub shows it merged, as after a lost response: nothing is left to land.
			forgetHeads(state, number);
			this.lines.push(`merged ${number}`);
			return this.end(build, {
				status: "completed",
				conclusion: "success",
				title: "Merged",
				summary: "GitHub shows this pull request merged.",
			});
		}
		if ("reason" in result) return this.refused(build, plan, entry, result.reason, result.detail);
		forgetHeads(state, number);
		const landed = await landedCommit(merge, this.name, method, result.sha, test.tree, prepared.head);
		// The ruleset leaves the watcher the base's only writer, so a moved parent is an admin's bypass.
		if (landed.parent !== build.base)
			this.deps.warn(
				`quest land watch: the base moved before ${method} #${number}: expected parent ${build.base}, got ${landed.parent}`,
			);
		if (landed.faults.length > 0)
			this.deps.warn(
				`CRITICAL: GitHub ${method} #${number} at ${result.sha} ${landed.faults.join(", and ")}. It stays merged`,
			);
		this.lines.push(`landed ${number} ${result.sha}`);
		const verified = landed.parent === build.base && landed.faults.length === 0 ? result.sha : undefined;
		await this.end(build, landedView(result.sha), prepared.head, verified);
	}

	/** Settle a fallback landing, finished or not. */
	async fallen(build: Build, done: string | null): Promise<void> {
		if (done) this.lines.push(done);
		if (done?.startsWith("landed ")) {
			const sha = done.split(" ")[2];
			return this.end(build, landedView(sha), build.entry.head, sha);
		}
		// The base moved or the pick left the queue: the next pass rebuilds or forgets it. A refused push
		// ejected the PR, with its comment.
		return this.end(
			build,
			done?.startsWith("ejected ")
				? {
						status: "completed",
						conclusion: "failure",
						title: "Removed from the queue",
						summary: "GitHub refused the push of the tested commit to the base.",
					}
				: undefined,
		);
	}

	/** Why `entry`'s pinned head may not build or land, as {@link unclearedPick} says; null when it may. */
	uncleared(entry: Entry): Promise<string | null> {
		return unclearedPick(this.github, this.repository, this.base, entry);
	}

	/** Settle a landing GitHub refused, or one that found the pick changed. */
	async refused(build: Build, plan: Plan, entry: Entry, reason: string, detail: string): Promise<void> {
		this.lines.push(`refused ${entry.number} ${reason}`);
		// A conflict with a head that holds the tested base comes from a base that moved since: rebuild.
		if (reason === "merge_conflict") return this.end(build);
		// A writer's push or a maintainer's withdrawal ends the pick; the next pass ejects it for a moved
		// head and forgets a withdrawn one.
		if (reason === "head_moved" || reason === "left_queue")
			return this.end(build, {
				status: "completed",
				conclusion: "neutral",
				title: "Left the queue",
				summary: detail,
			});
		if (reason === "tree_mismatch") this.deps.warn(`CRITICAL: ${detail}`);
		const ejected = reason === "tree_mismatch" || reason === "security_pass" ? reason : "merge_refused";
		await eject(this.github, plan, ejection(entry, ejected, excerpt(detail)));
		forgetHeads(this.queue.state, entry.number);
		await this.end(build, {
			status: "completed",
			conclusion: "failure",
			title: "Removed from the queue",
			summary: excerpt(detail),
		});
	}

	/** Where `build`'s required checks stand on its test commit, and the runs on its branch. */
	async status(build: Build, required: RequiredCheck[]) {
		const commit = build.test!.commit;
		const checks = await requiredChecks(this.github, this.repository, commit, required);
		const runs = (
			await listed(
				this.github,
				`/repos/${this.name}/actions/runs?head_sha=${commit}&per_page=100`,
				"workflow_runs",
			)
		).filter((run) => run.head_branch === build.branch);
		return { ...checks, runs };
	}

	/** Check all live holds and policy ejections before any candidate can start or land. */
	async eligible(plan: Plan, held: Set<number>): Promise<Entry[]> {
		held.clear();
		const disarm = async (item: Ejection) => {
			// An ejection ends a paused pick, which any arm would otherwise continue.
			const paused = requeuedHeads(this.queue.state, item.number);
			if (paused?.paused) endPick(this.queue.state, item.number, paused.pick);
			if (await eject(this.github, plan, item)) this.lines.push(`ejected ${item.number} ${item.reason}`);
			forgetHeads(this.queue.state, item.number);
		};
		for (const item of plan.eject) {
			await disarm(item);
			this.ended.add(item.number);
		}
		for (const entry of plan.queue) {
			if (this.ended.has(entry.number)) continue;
			const pull = await readPull(this.github, entry.id);
			if (isHeld(pull)) {
				held.add(entry.number);
				continue;
			}
			// A deleted fork reports no repository. The live pull distinguishes it from the base repository.
			const fork = this.queue.refuseForks && isFork(pull, this.name);
			const caused = fork ? null : causedByRefusal(pull);
			const uncleared = fork || caused !== null ? null : await this.uncleared(entry);
			const detail = fork ? "fork pull requests cannot use the private runner" : (caused ?? uncleared);
			if (detail === null) continue;
			await disarm(ejection(entry, fork ? "fork_head" : caused !== null ? "caused_by" : "security_pass", detail));
			this.ended.add(entry.number);
			await this.show(entry.number, entry.head, {
				status: "completed",
				conclusion: "failure",
				title: "Removed from the queue",
				summary: fork ? "Fork pull requests cannot use the private runner." : detail,
			});
		}
		return plan.queue.filter((entry) => !held.has(entry.number) && !this.ended.has(entry.number));
	}

	/** Any break in the eligible prefix invalidates the suffix without blaming its picks. */
	async reconcile(plan: Plan, picks: Entry[], held: Set<number>): Promise<{ lost: Build["lost"]; left: boolean }> {
		const { builds, queue } = this;
		const bad = builds.findIndex(
			(build, index) =>
				index >= queue.concurrency ||
				!samePick(build, picks[index]) ||
				build.base !== (index === 0 ? plan.base.sha : builds[index - 1].test!.commit),
		);
		let lost: Build["lost"];
		let left = false;
		if (bad === -1) return { lost, left };
		const first = builds[0];
		if (first.base !== plan.base.sha) {
			// GitHub's queue snapshot can lag a successful landing. Keep the stack while Git still has its base.
			const live = await remoteHead(queue.root, this.remote, `refs/heads/${this.base}`, queue.read);
			if (live !== plan.base.sha) throw new Error(`the queue view of ${this.base} has not caught up to ${live}`);
			if (samePick(first, picks[0])) {
				this.lines.push(`rebuilding ${first.entry.number} on ${plan.base.sha}`);
				lost = first.lost && { pushes: first.lost.pushes, stalled: false };
			}
		}
		for (const build of builds.slice(bad)) {
			const { number, head } = build.entry;
			// Live policy ejections already showed their outcome. Plan ejections only disarmed.
			if (!plan.eject.some((item) => item.number === number) && this.ended.has(number)) continue;
			if (picks.some((entry) => samePick(build, entry))) continue;
			await this.show(number, head, {
				status: "completed",
				conclusion: "neutral",
				title: "Left the queue",
				summary: held.has(number)
					? "Another session holds this pull request."
					: "The pick ended while it was building.",
			});
			this.lines.push(`left ${number}`);
			left = true;
		}
		await this.discard(bad);
		return { lost, left };
	}

	/** Attribute failures only to the first build, whose base has landed. */
	async waitForHead(
		build: Build,
		entry: Entry,
		status: Awaited<ReturnType<Queue["status"]>>,
	): Promise<{ kind: "pending" | "dropped" | "stalled" } | { kind: "repush"; lost: NonNullable<Build["lost"]> }> {
		const pushes = build.lost?.pushes ?? 0;
		const silent = status.runs.length === 0 && !status.reported;
		if (!silent && build.lost?.stalled) {
			build.started = new Date(this.deps.now()).toISOString();
			build.lost = { pushes, stalled: false };
			this.saveBuilds();
			this.lines.push(`recovered ${entry.number}`);
		}
		const elapsed = this.deps.now() - Date.parse(build.started);
		if (status.failing.length > 0 || (!silent && elapsed >= this.queue.timeout * 60_000)) {
			const timeout = status.failing.length === 0;
			await this.drop(
				build,
				timeout ? "checks_timed_out" : "failed_checks",
				await failingJobs(this.github, this.name, status.runs, timeout),
			);
			return { kind: "dropped" };
		}
		if (!silent || elapsed < LOST_PUSH_GRACE * 60_000) {
			await this.showBuild(build, 0, status);
			return { kind: "pending" };
		}
		if (pushes < LOST_PUSH_RETRIES) {
			await this.discard(0);
			this.lines.push(`repushing ${entry.number} ${pushes + 1}`);
			return { kind: "repush", lost: { pushes: pushes + 1, stalled: false } };
		}
		const detail = `GitHub Actions created no workflow run for \`${build.branch}\` at ${build.test!.commit} after ${pushes + 1} pushes, each given ${LOST_PUSH_GRACE} minutes.`;
		if (!build.lost?.stalled) {
			this.deps.warn(`queue stalled on ${entry.number}: ${detail}`);
			build.lost = { pushes, stalled: true };
			this.saveBuilds();
			this.lines.push(`stalled ${entry.number}`);
		}
		await this.show(entry.number, entry.head, {
			status: "in_progress",
			title: "Stalled: no workflow run",
			summary: `${detail} The queue holds this pull request until a run starts or the pick ends; check GitHub Actions' status and the queue workflow's triggers.`,
		});
		await this.discard(1);
		return { kind: "stalled" };
	}

	/** Stop stacking past a speculative failure while its parent can still change the result. */
	async watchChildren(required: RequiredCheck[]): Promise<boolean> {
		for (let index = 1; index < this.builds.length; index++) {
			const child = this.builds[index];
			const checks = await this.status(child, required);
			const elapsed = this.deps.now() - Date.parse(child.started);
			const silent = checks.runs.length === 0 && !checks.reported;
			const blocked =
				checks.failing.length > 0 ||
				(checks.pending.length > 0 && elapsed >= (silent ? LOST_PUSH_GRACE : this.queue.timeout) * 60_000);
			await this.showBuild(child, index, checks, blocked);
			if (blocked) {
				await this.discard(index + 1);
				return false;
			}
		}
		return true;
	}

	/** Show each candidate on its pinned PR, including the work ahead of a speculative build. */
	async showBuild(build: Build, index: number, status?: Awaited<ReturnType<Queue["status"]>>, waiting = false) {
		const { number, approved } = build.entry;
		const parent = build.parentNumber;
		const url = status?.runs.map((run) => string(run.html_url)).at(0);
		const detail = waiting
			? "The queue will evaluate this result once its parent lands."
			: status?.pending.length
				? `Waiting on ${status.pending.map((name) => `\`${name}\``).join(", ")}.`
				: "Waiting for its turn to land.";
		await this.show(number, approved, {
			status: "in_progress",
			title:
				parent === undefined
					? `Building on ${this.base}`
					: `Building speculatively (#${index + 1} behind #${parent})`,
			summary: `The queue is building this pull request on ${build.base}. ${status ? detail : ""}`.trimEnd(),
			...(url ? { url } : {}),
		});
	}
}

/** Whether `pull`'s head is outside `repository`: in a fork, or in one since deleted. */
const isFork = (pull: ObjectValue, repository: string): boolean =>
	pull.headRepository == null ||
	string(object(pull.headRepository).nameWithOwner).toLowerCase() !== repository.toLowerCase();

const landedView = (sha: string): View => ({
	status: "completed",
	conclusion: "success",
	title: "Landed",
	summary: `The queue landed this pull request as ${sha}.`,
});

const ordinal = (index: number, count: number) => `Position ${index + 1} of ${count}`;

/** Whether an entry is the same arm of the same pinned head. */
const samePick = (build: Build, entry: Entry | undefined) =>
	entry?.number === build.entry.number &&
	entry.enabledAt === build.entry.enabledAt &&
	entry.approved === build.entry.approved;

/** One pass reconciles the persisted stack with live picks, lands its green prefix, and fills idle slots. */
export async function ownPass(
	repository: Repository,
	base: string,
	queue: OwnQueue,
	deps: GitHubDependencies,
	fix?: FixContext,
): Promise<Pass> {
	const github = new GitHub(deps);
	const app = account(string(object((await github.graphql("query { viewer { login } }", {})).viewer).login));
	const own = new Queue(repository, base, queue, deps, app, fix !== undefined);
	const { state } = queue;
	const { builds } = own;
	let again = false;
	const unfinished = builds[0];
	if (unfinished?.drop) {
		own.ended.add(unfinished.entry.number);
		await own.finishDrop(unfinished);
		again = true;
	}
	if (!queue.pruned) {
		await own.prune();
		queue.pruned = true;
	}
	const fallen = await finishFallback(queue.root, state, deps, queue.token, queue.read);
	if (fallen) {
		const first = builds[0];
		if (first && fallen.split(" ")[1] === String(first.entry.number)) {
			own.ended.add(first.entry.number);
			await own.fallen(first, fallen);
			again = true;
		} else own.lines.push(fallen);
	}

	const required = (await requirements(github, repository, base)).checks.filter((check) => check.name !== LAND_CHECK);
	if (required.length === 0)
		throw new Error(
			`${own.name}'s ${base} requires no check besides ${LAND_CHECK}, so the queue has no build result to wait for`,
		);
	const resolve = () => resolvePreparedQueue(queue.root, state, repository, { base, method: queue.method }, deps);
	let plan = await resolve();
	const held = new Set<number>();
	let picks: Entry[];
	let fill = true;
	let lost: Build["lost"];
	for (;;) {
		picks = await own.eligible(plan, held);
		const reconciled = await own.reconcile(plan, picks, held);
		lost = reconciled.lost;
		again ||= reconciled.left;

		const build = builds[0];
		if (!build) break;
		const entry = picks[0];
		const status = await own.status(build, required);
		if (status.failing.length === 0 && status.pending.length === 0) {
			await own.land(build, plan, entry);
			again = true;
			if (builds.length === 0) {
				// A new build needs a fresh plan after a landing attempt.
				fill = false;
				break;
			}
			plan = await resolve();
			continue;
		}

		const outcome = await own.waitForHead(build, entry, status);
		if (outcome.kind === "dropped") again = true;
		else if (outcome.kind === "repush") lost = outcome.lost;
		else if (outcome.kind === "stalled") fill = false;
		else fill = await own.watchChildren(required);
		break;
	}

	picks = picks.filter((entry) => !own.ended.has(entry.number));
	for (const [index, entry] of picks.entries()) {
		if (!own.restacking.has(entry.number)) continue;
		await own.show(entry.number, entry.approved, {
			status: "queued",
			title: ordinal(index, picks.length),
			summary: "The queue will rebuild this pull request on its new base.",
		});
	}
	if (fill) {
		for (const entry of picks.slice(builds.length)) {
			if (builds.length >= queue.concurrency) break;
			const started = await own.start(plan, entry, lost);
			lost = undefined;
			if (!started) {
				if (builds.length > 0) break; // Speculative conflict. Keep this pick ahead of the rest.
				again = true;
				continue;
			}
			await own.showBuild(started, builds.length - 1);
		}
	}

	picks = picks.filter((entry) => !own.ended.has(entry.number));
	const open = new Set<number>();
	for (const entry of plan.queue) {
		if (own.ended.has(entry.number)) continue;
		open.add(entry.number);
		if (builds.some((build) => samePick(build, entry))) continue;
		const index = picks.indexOf(entry);
		await own.show(
			entry.number,
			entry.head,
			held.has(entry.number)
				? {
						status: "queued",
						title: "Held",
						summary: "Another session holds this pull request; it keeps its place until the hold clears.",
					}
				: {
						status: "queued",
						title: ordinal(index, picks.length),
						summary: `The queue lands pull requests in pick order. ${index} ahead of this one.`,
					},
		);
	}

	// A pick waiting on its own required checks or an approval shows what, so the wait is never silent.
	for (const waiting of plan.waiting ?? []) {
		open.add(waiting.number);
		const waits = [
			...waiting.pending.map((name) => `the required check or workflow \`${name}\` to pass`),
			...(waiting.approval ? [`an approving review, which ${base} requires`] : []),
		];
		await own.show(waiting.number, waiting.head, {
			status: "queued",
			title: "Waiting",
			summary: `It keeps its place and joins the queue once nothing is left to wait for: ${waits.join(", ")}.`,
		});
	}
	await own.leave(open, "The pick ended: its auto-merge was disabled, or it closed.");
	if (fix)
		own.lines.push(
			...(await advanceFixes(own.name, plan.base, state, fix, deps, { kind: "own", method: queue.method })),
		);
	return { lines: own.lines, again };
}

/**
 * Leave the own queue once the base has GitHub's merge queue: finish a drop a restart interrupted, end
 * the build in progress, and complete every queue check. A pass that finds no own queue state does nothing.
 */
export async function leaveOwnQueue(
	repository: Repository,
	base: string,
	queue: OwnQueue,
	deps: GitHubDependencies,
	fixing: boolean,
): Promise<string[]> {
	if (!existsSync(buildPath(queue.state)) && !existsSync(shownPath(queue.state))) return [];
	const github = new GitHub(deps);
	const app = account(string(object((await github.graphql("query { viewer { login } }", {})).viewer).login));
	const own = new Queue(repository, base, queue, deps, app, fixing);
	const first = own.builds[0];
	if (first?.drop) await own.finishDrop(first);
	await own.discard(0);
	await own.prune();
	rmSync(buildPath(queue.state), { force: true });
	await own.leave(new Set(), `${base} lands through GitHub's merge queue now.`);
	rmSync(shownPath(queue.state), { force: true });
	return [...own.lines, "left the own queue"];
}
