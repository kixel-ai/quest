// `quest land watch` against a fake of the GitHub records it reads: merge queue events and `merge_group` builds.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, test } from "bun:test";

import { GitHub, type GitHubDependencies } from "../packages/core/src/github/client";
import { bodyDigest, reviewTarget } from "../packages/core/src/github/review-trust";
import { CHECK_LOG } from "../packages/cli/src/land-checks";
import { COLLECTION_ATTEMPTS, REQUEUE_LIMIT, carriedBy, history } from "../packages/cli/src/land-fixer";
import {
	ACTIVE_MAX_DELAY,
	ACTIVE_MIN_DELAY,
	activePollDelay,
	daemonLoop,
	IDLE_DELAY,
	memoryResponseCache,
	privateRepository,
	type RateLimit,
	recordRateLimit,
} from "../packages/cli/src/land-daemon";
import {
	createWatchIteration,
	jobsSection,
	SETTLE,
	watchPass as runWatchPass,
	watchPermissions,
} from "../packages/cli/src/land-watch";
import { queued, queueSetup, report, REPOSITORY as FORGE_REPOSITORY } from "./land-shared";

const watchPass = async (...args: Parameters<typeof runWatchPass>) => (await runWatchPass(...args)).lines;
import {
	activeFixes,
	clip,
	endPick,
	type FixContext,
	HELD,
	readyFixes,
	readRemoval,
	refuseContributor,
	runnerFailure,
} from "../packages/cli/src/land-watch-fix";
import { extractDropSignature, findBrokenBase, recordBrokenBase } from "../packages/cli/src/land-watch-base";
import {
	type FlakyTest,
	firstMilestone,
	flakyName,
	flakyQuest,
	RECENT,
	readFlaky,
	mergeBranch,
	recordFlaky,
	saveFlaky,
	writeKnownFlaky,
} from "../packages/cli/src/land-watch-flaky";
import { parseRedQuest, readRed, redQuest, redSuites, updateRedQuest } from "../packages/cli/src/land-watch-red";
import { parseQuestManifest } from "../packages/core/src/core/manifest";
import { check as checkDocs, parse as parseDoc } from "../packages/core/src/core";
import { committedSources } from "../packages/cli/src/tree";
import { FLAKY_INPUT, type KnownFlaky } from "../packages/cli/src/land-fix";
import { configure, GIT_SETTINGS, initRepository, readRemote, tempDir } from "./fixture";
import { track } from "./fixers";
import { stubEnv } from "./stubs";

const REPOSITORY = { owner: "upstream", repo: "project" };

const BASE = "b".repeat(40);
/** The base the merge group was built on, which its branch names. */
const BUILT = "c".repeat(40);
const HEAD = "a".repeat(40);
/** A merge group commit, which a removal names as its `beforeCommit`. */
const GROUP = "9".repeat(40);
const PUSHED = "d".repeat(40);
const APP = "moq-bot";

interface Removed {
	id: string;
	createdAt: string;
	reason: string;
	actor: string;
	enqueuer?: string;
	before?: string | null;
}
interface Added {
	createdAt: string;
	actor: string;
}
interface Pull {
	number: number;
	/** Its head, unless the world has an upstream repository, where its branch holds it. */
	head: string;
	removals: Removed[];
	enqueues: Added[];
	state?: string;
	/** `mergeStateStatus`, CLEAN by default. */
	mergeState?: string;
	/** `reviewDecision`, null by default: the base requires no review. */
	reviewDecision?: string;
	/** Its base branch, main by default. */
	base?: string;
	/** When it joined the merge queue, while it is in it. */
	queued?: string;
	/** When auto-merge was armed, while it is. */
	armed?: string;
	body?: string;
	title?: string;
	/** Its head branch, `branch-<number>` by default. */
	branch?: string;
	/** Its head branch's pushes, oldest first, in place of those its removals imply. */
	pushes?: { sha: string; at: string }[];
	labels?: string[];
	/** The repository its head is in, when it is a fork of the base. */
	fork?: string;
	/** Its author's login and association with the base, a maintainer who owns it by default. */
	author?: { login: string; association: string; bot?: boolean };
	/** Its reviews, threads, and comments as the signal reader reads them; none by default. */
	activity?: Record<string, unknown>;
	/** The accounts that post a commit status its base requires, by commit; none by default. */
	requiredBy?: Record<string, string[]>;
}
interface Job {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	steps?: { name: string; conclusion: string | null }[];
	log?: string;
}
interface Run {
	id: number;
	name: string;
	head_branch: string;
	head_sha: string;
	created_at: string;
	conclusion: string | null;
	status?: string;
	event?: "push" | "merge_group" | "schedule";
	html_url?: string;
	run_attempt?: number;
	head_repository?: { full_name: string };
	workflow_id?: number;
	jobs: Job[];
}
interface World {
	pulls: Pull[];
	runs: Run[];
	comments: Record<number, { user: { login: string }; body: string }[]>;
	/** Requests the fake answered, as `METHOD path`. */
	requests: string[];
	/** Each mutation, as `name number head`. */
	mutations: string[];
	now: number;
	/** The upstream repository that holds each PR's branch, `branch-<number>`. */
	origin?: string;
	/** Texts whose comment GitHub refuses to post, each once, found in `#<number> <body>`. */
	refuse?: string[];
	/** A read of a PR's queue state that fails, once. */
	unreadable?: (pull: Pull) => boolean;
	/** PRs whose push activity GitHub has not listed yet. */
	unlisted?: number[];
	/** The checks each head reported from the PR's own CI, as `statusCheckRollup` contexts, with each job's log by ID. */
	checks?: Record<string, Record<string, unknown>[]>;
	checkLogs?: Record<number, string>;
	/** Called on each read of a PR's push activity, as a change GitHub makes while the watcher reads it. */
	onActivity?: (pull: Pull) => void;
	/** GitHub's refusal of an enqueue of `pull`, if it refuses one. */
	refuseEnqueue?: (pull: Pull) => string | undefined;
	dropEnqueueReply?: boolean;
	/** Called on each read of a PR's queue state, as a change GitHub makes while the watcher reads it. */
	onPull?: (pull: Pull) => void;
	onLandingState?: (pull: Pull) => void;
	/** The `quest review` statuses set on each commit, oldest first; GitHub's listing keeps only each commit's newest. */
	reviews?: Record<string, Record<string, unknown>[]>;
	/** An HTTP status GitHub answers each listing of workflow runs with, as an outage. */
	runsStatus?: number;
}

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 12, minutes)).toISOString().replace(".000", "");

function world(pulls: Pull[], runs: Run[] = []): World {
	return { pulls, runs, comments: {}, requests: [], mutations: [], now: Date.parse(at(0)) };
}

/** A PR's head: its branch in the upstream repository, when the world has one. */
function headOf(world: World, pull: Pull): string {
	return world.origin ? git(world.origin, "rev-parse", `refs/heads/${branchOf(pull)}`) : pull.head;
}

const branchOf = (pull: Pull) => pull.branch ?? `branch-${pull.number}`;
const labelsOf = (pull: Pull) => ({ nodes: (pull.labels ?? []).map((name) => ({ name })) });

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function removalNode(event: Removed) {
	return {
		id: event.id,
		createdAt: event.createdAt,
		reason: event.reason,
		actor: { login: event.actor },
		enqueuer: event.enqueuer === undefined ? { login: "maintainer" } : { login: event.enqueuer },
		// GitHub's `beforeCommit` is the merge group's commit on the base, never the PR's head.
		beforeCommit: event.before === null ? null : { oid: GROUP },
	};
}

/**
 * The head branch's push activity, newest first, as GitHub's `/activity` lists it. Each removal's
 * dropped head (`before`) was pushed a second before the enqueue that preceded the removal; a current
 * head that is none of them was pushed after the last removal, as a push that ends the pick is.
 */
function pushes(world: World, pull: Pull) {
	const rows: { activity_type: string; after: string; timestamp: string }[] = [];
	const stamp = (time: number) => new Date(time).toISOString().replace(".000", "");
	if (pull.pushes)
		return pull.pushes.map((push) => ({ activity_type: "push", after: push.sha, timestamp: push.at })).reverse();
	for (const event of pull.removals) {
		const enqueued = pull.enqueues.filter((added) => added.createdAt <= event.createdAt).at(-1)?.createdAt;
		const time = Date.parse(enqueued ?? event.createdAt) - 1000;
		rows.push({ activity_type: "push", after: event.before ?? HEAD, timestamp: stamp(time) });
	}
	const current = headOf(world, pull);
	if (!rows.some((row) => row.after === current)) {
		const last = Math.max(Date.parse(at(-100)), ...pull.removals.map((event) => Date.parse(event.createdAt)));
		rows.push({ activity_type: "push", after: current, timestamp: stamp(last + 1000) });
	}
	return rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** Removals since `since`, paged two at a time so a PR's further pages are read by node. */
function removalPage(pull: Pull, since: string, after: unknown) {
	const all = pull.removals.filter((event) => event.createdAt >= since);
	const start = typeof after === "string" ? Number(after) : 0;
	const end = Math.min(start + 2, all.length);
	return {
		nodes: all.slice(start, end).map(removalNode),
		pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
	};
}

function deps(world: World): GitHubDependencies {
	return {
		token: "fake",
		quota: "wait",
		now: () => world.now,
		sleep: async () => {},
		warn: () => {},
		fetch: (async (input, init) => {
			const url = new URL(String(input));
			const path = url.pathname;
			world.requests.push(`${init?.method ?? "GET"} ${path}`);
			if (path === "/graphql") {
				const { query, variables } = JSON.parse(String(init?.body));
				if (query.includes("viewer")) return Response.json({ data: { viewer: { login: `${APP}[bot]` } } });
				if (query.includes("defaultBranchRef"))
					return Response.json({ data: { repository: { defaultBranchRef: { name: "main" } } } });
				if (query.includes("query ReviewStatuses")) {
					const nodes = Object.entries(world.reviews ?? {}).map(([oid, set]) => ({
						commit: { oid, status: { context: set.at(-1) ?? null } },
					}));
					return Response.json({
						data: {
							repository: {
								pullRequest: {
									commits: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes },
								},
							},
						},
					});
				}
				const pullOf = () => world.pulls.find((item) => `PR_${item.number}` === variables.id)!;
				const aliases = [...query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)].map((m) => Number(m[1]));
				if (aliases.length) {
					const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
					const activity = (pull: Pull) => ({
						headRefOid: headOf(world, pull),
						commits: { nodes: [{ commit: { oid: headOf(world, pull), committedDate: at(-100) } }] },
						reviews: empty,
						reviewThreads: empty,
						comments: empty,
						...pull.activity,
					});
					return Response.json({
						data: {
							repository: Object.fromEntries(
								aliases.map((n) => [`p${n}`, activity(world.pulls.find((pull) => pull.number === n)!)]),
							),
						},
					});
				}
				if (query.includes("query RequiredPosters(")) {
					const pull = world.pulls.find((item) => item.number === variables.number)!;
					const nodes = (pull.requiredBy?.[String(variables.oid)] ?? []).map((login) => ({
						__typename: "StatusContext",
						isRequired: true,
						creator: login.endsWith("[bot]")
							? { __typename: "Bot", login: login.slice(0, -5) }
							: { __typename: "User", login },
					}));
					const contexts = { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
					return Response.json({ data: { repository: { object: { statusCheckRollup: { contexts } } } } });
				}
				if (query.includes("statusCheckRollup")) {
					expect(variables.id).toMatch(/^PR_\d+$/);
					const contexts = world.checks?.[variables.sha];
					// One context a page, so a second page is read by its cursor.
					const start = variables.after === null ? 0 : Number(variables.after);
					const rollup =
						contexts === undefined
							? null
							: {
									contexts: {
										nodes: contexts.slice(start, start + 1),
										pageInfo: {
											hasNextPage: start + 1 < contexts.length,
											endCursor: String(start + 1),
										},
									},
								};
					return Response.json({ data: { repository: { object: { statusCheckRollup: rollup } } } });
				}
				const mutation = /^\s*mutation[^{]*\{\s*(\w+)/.exec(query)?.[1];
				if (mutation === "dequeuePullRequest" || mutation === "disablePullRequestAutoMerge") {
					const pull = pullOf();
					// Like GitHub, which refuses to disable an auto-merge request that is gone.
					if (
						mutation === "disablePullRequestAutoMerge" &&
						pull.armed === undefined &&
						pull.queued === undefined
					)
						return Response.json({
							errors: [{ type: "UNPROCESSABLE", message: "auto-merge is not enabled" }],
						});
					world.mutations.push(`${mutation} ${pull.number}`);
					// Like GitHub, leaving the queue also disarms auto-merge.
					if (mutation === "dequeuePullRequest") pull.queued = undefined;
					pull.armed = undefined;
					return Response.json({ data: { [mutation]: { clientMutationId: null } } });
				}
				if (mutation === "enqueuePullRequest" || mutation === "enablePullRequestAutoMerge") {
					const pull = pullOf();
					world.mutations.push(`${mutation} ${pull.number} ${variables.sha}`);
					if (variables.sha !== headOf(world, pull))
						return Response.json({ errors: [{ type: "UNPROCESSABLE", message: "head moved" }] });
					const refusal = mutation === "enqueuePullRequest" ? world.refuseEnqueue?.(pull) : undefined;
					if (refusal) return Response.json({ errors: [{ type: "UNPROCESSABLE", message: refusal }] });
					const now = new Date(world.now).toISOString().replace(".000", "");
					if (mutation === "enablePullRequestAutoMerge") pull.armed = now;
					else {
						pull.queued = now;
						pull.enqueues.push({ createdAt: now, actor: APP });
						if (world.dropEnqueueReply) {
							world.dropEnqueueReply = false;
							return Response.json({}, { status: 502 });
						}
					}
					const mergeQueueEntry = pull.queued ? { pullRequest: { headRefOid: headOf(world, pull) } } : null;
					const pullRequest = {
						headRefOid: headOf(world, pull),
						merged: false,
						mergeQueueEntry,
						autoMergeRequest: pull.armed ? { commitBody: variables.body ?? null } : null,
					};
					return Response.json({
						data: { [mutation]: { clientMutationId: null, mergeQueueEntry, pullRequest } },
					});
				}
				if (query.includes("mergeStateStatus") && !query.includes("pullRequests(states: OPEN")) {
					const pull = pullOf();
					world.onPull?.(pull);
					if (world.unreadable?.(pull)) {
						world.unreadable = undefined;
						return Response.json({ errors: [{ type: "INTERNAL", message: "unavailable" }] });
					}
					return Response.json({
						data: {
							node: {
								number: pull.number,
								body: pull.body ?? "",
								repository: { nameWithOwner: "upstream/project" },
								state: pull.state ?? "OPEN",
								baseRefName: pull.base ?? "main",
								headRefOid: headOf(world, pull),
								mergeStateStatus: pull.mergeState ?? "CLEAN",
								reviewDecision: pull.reviewDecision ?? null,
								mergeQueueEntry: pull.queued ? { enqueuedAt: pull.queued } : null,
								autoMergeRequest: pull.armed ? { enabledAt: pull.armed } : null,
								labels: labelsOf(pull),
							},
						},
					});
				}
				if (query.includes("ADDED_TO_MERGE_QUEUE_EVENT")) {
					const pull = world.pulls.find((item) => `PR_${item.number}` === variables.id)!;
					const nodes = pull.enqueues.map((event) => ({
						createdAt: event.createdAt,
						actor: { login: event.actor },
						enqueuer: { login: event.actor === APP ? `${APP}[bot]` : event.actor },
					}));
					return Response.json({ data: { node: { timelineItems: { nodes } } } });
				}
				if (query.includes("query LandingState") || query.includes("headRefOid merged mergeQueueEntry")) {
					const pull = pullOf();
					if (query.includes("query LandingState")) world.onLandingState?.(pull);
					if (world.unreadable?.(pull)) {
						world.unreadable = undefined;
						return Response.json({ errors: [{ type: "INTERNAL", message: "unavailable" }] });
					}
					return Response.json({
						data: {
							node: {
								headRefOid: headOf(world, pull),
								headRefName: branchOf(pull),
								headRepository: { nameWithOwner: pull.fork ?? "upstream/project" },
								merged: pull.state === "MERGED",
								mergeQueueEntry: pull.queued ? { id: `MQE_${pull.number}` } : null,
								autoMergeRequest: pull.armed ? { enabledAt: pull.armed, commitBody: "" } : null,
							},
						},
					});
				}
				if (query.includes("node(id: $id)")) {
					const pull = world.pulls.find((item) => `PR_${item.number}` === variables.id)!;
					return Response.json({
						data: { node: { removals: removalPage(pull, variables.since, variables.after) } },
					});
				}
				if (query.includes("pullRequests(states: OPEN")) {
					expect(variables.base).toBe("main");
					return Response.json({
						data: {
							repository: {
								ref: {
									target: {
										oid: world.origin ? git(world.origin, "rev-parse", "refs/heads/main") : BASE,
									},
								},
								pullRequests: {
									nodes: world.pulls.map((pull) => ({
										id: `PR_${pull.number}`,
										number: pull.number,
										url: `https://github.com/upstream/project/pull/${pull.number}`,
										title: `PR ${pull.number}`,
										body: pull.body ?? "",
										headRefOid: headOf(world, pull),
										headRefName: branchOf(pull),
										maintainerCanModify: false,
										headRepository: { nameWithOwner: pull.fork ?? "upstream/project" },
										mergeStateStatus: pull.mergeState ?? "CLEAN",
										reviewDecision: pull.reviewDecision ?? null,
										mergeQueueEntry: pull.queued ? { id: `MQE_${pull.number}` } : null,
										autoMergeRequest: pull.armed ? { enabledAt: pull.armed, commitBody: "" } : null,
										labels: labelsOf(pull),
										removals: removalPage(pull, variables.since, null),
									})),
									pageInfo: { hasNextPage: false, endCursor: null },
								},
							},
						},
					});
				}
				throw new Error(`unexpected query: ${query}`);
			}
			if (path === "/repos/upstream/project/actions/runs") {
				if (world.runsStatus !== undefined) return new Response("unavailable", { status: world.runsStatus });
				const event = url.searchParams.get("event");
				const sha = url.searchParams.get("head_sha");
				const branch = url.searchParams.get("branch");
				const created = url.searchParams.get("created");
				if (event === "push") expect(branch).toBe("main");
				const [from, to] = created ? created.split("..") : [undefined, undefined];
				return Response.json({
					workflow_runs: world.runs
						.filter(
							(run) =>
								(!from || (run.created_at >= from && run.created_at <= to!)) &&
								(!event || (run.event ?? "merge_group") === event) &&
								(!sha || run.head_sha === sha) &&
								(!branch || run.head_branch === branch),
						)
						.map(({ jobs: _, ...run }) => ({ status: "completed", ...run })),
				});
			}
			const jobs = /^\/repos\/upstream\/project\/actions\/runs\/(\d+)\/jobs$/.exec(path);
			if (jobs) {
				// Two jobs a page, so a failing job past the first page is read only by following its link.
				const run = world.runs.find((item) => item.id === Number(jobs[1]))!;
				const page = Number(url.searchParams.get("page") ?? 1);
				const more = run.jobs.length > page * 2;
				return Response.json(
					{
						jobs: run.jobs.slice((page - 1) * 2, page * 2).map(({ log: _, ...job }) => ({
							...job,
							html_url: `https://github.com/upstream/project/actions/runs/${run.id}/job/${job.id}`,
						})),
					},
					more ? { headers: { Link: `<https://api.github.com${path}?page=${page + 1}>; rel="next"` } } : {},
				);
			}
			const logs = /^\/repos\/upstream\/project\/actions\/jobs\/(\d+)\/logs$/.exec(path);
			if (logs) {
				const job = world.runs.flatMap((run) => run.jobs).find((item) => item.id === Number(logs[1]));
				const log = job?.log ?? world.checkLogs?.[Number(logs[1])];
				return log === undefined ? new Response("missing", { status: 404 }) : new Response(log);
			}
			if (path === "/repos/upstream/project/pulls") {
				if (init?.method === "POST") {
					const { title, head, base, body } = JSON.parse(String(init.body));
					expect(base).toBe("main");
					const number = Math.max(...world.pulls.map((item) => item.number)) + 1;
					const branch = head.replace(/^upstream:/, "");
					world.pulls.push({
						number,
						head: headOf(world, { number, branch } as Pull),
						branch,
						title,
						body,
						removals: [],
						enqueues: [],
					});
					return Response.json({ number, node_id: `PR_${number}` }, { status: 201 });
				}
				const head = url.searchParams.get("head");
				return Response.json(
					world.pulls
						.filter((item) => `upstream:${branchOf(item)}` === head && (item.state ?? "OPEN") === "OPEN")
						.map((item) => ({ number: item.number, node_id: `PR_${item.number}` })),
				);
			}
			const permission = /^\/repos\/upstream\/project\/collaborators\/([^/]+)\/permission$/.exec(path);
			if (permission) return Response.json({ permission: permission[1] === "maintainer" ? "admin" : "read" });
			// A commit's tree and parents, from the upstream repository.
			const commit = /^\/repos\/upstream\/project\/git\/commits\/(\w+)$/.exec(path);
			if (commit && world.origin) {
				const [tree, ...parents] = git(world.origin, "rev-list", "--no-walk", "--format=%T %P", commit[1]!)
					.split("\n")[1]!
					.split(" ")
					.filter(Boolean);
				return Response.json({ sha: commit[1], tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) });
			}
			// A PR's files, from the upstream repository when the world has one.
			const compared = /^\/repos\/upstream\/project\/compare\/([^/]+)\.\.\.(\w+)$/.exec(path);
			if (compared) {
				const [, base, head] = compared;
				const from = world.origin ? git(world.origin, "merge-base", `refs/heads/${base}`, head!) : GROUP;
				const changed = world.origin
					? git(world.origin, "diff", "--name-only", "--no-renames", from, head!)
					: "";
				const files = changed
					.split("\n")
					.filter(Boolean)
					.map((filename) => ({ filename }));
				return Response.json({ merge_base_commit: { sha: from }, files });
			}
			const pullPath = /^\/repos\/upstream\/project\/pulls\/(\d+)$/.exec(path);
			if (pullPath) {
				const pull = world.pulls.find((item) => item.number === Number(pullPath[1]))!;
				if (init?.method === "PATCH") pull.body = JSON.parse(String(init.body)).body;
				return Response.json({
					number: pull.number,
					base: { repo: { id: 1 } },
					head: { sha: headOf(world, pull), repo: { id: pull.fork === undefined ? 1 : 2 } },
					body: pull.body ?? "",
					user: { login: pull.author?.login ?? "maintainer", type: pull.author?.bot ? "Bot" : "User" },
					author_association: pull.author?.association ?? "OWNER",
				});
			}
			const comments = /^\/repos\/upstream\/project\/issues\/(\d+)\/comments$/.exec(path);
			if (comments) {
				const list = (world.comments[Number(comments[1])] ??= []);
				if (init?.method === "POST") {
					const comment = { user: { login: `${APP}[bot]` }, body: JSON.parse(String(init.body)).body };
					const refused =
						world.refuse?.findIndex((text) => `#${comments[1]} ${comment.body}`.includes(text)) ?? -1;
					if (refused >= 0) {
						world.refuse!.splice(refused, 1);
						return Response.json({ message: "refused" }, { status: 422 });
					}
					list.push(comment);
					return Response.json(comment, { status: 201 });
				}
				return Response.json(list);
			}
			const activity = /^\/repos\/upstream\/project\/activity$/.exec(path);
			if (activity) {
				const pull = world.pulls.find((item) => branchOf(item) === url.searchParams.get("ref"))!;
				world.onActivity?.(pull);
				return Response.json(world.unlisted?.includes(pull.number) ? [] : pushes(world, pull));
			}
			throw new Error(`unexpected request: ${path}`);
		}) as typeof fetch,
	};
}

const failedRun = (number: number, created: string, built = BUILT): Run => ({
	id: 7,
	name: "Check",
	head_branch: `gh-readonly-queue/main/pr-${number}-${built}`,
	head_sha: "e".repeat(40),
	created_at: created,
	conclusion: "failure",
	jobs: [
		{ id: 68, name: "fmt", status: "completed", conclusion: "success", log: "fine" },
		{ id: 69, name: "build", status: "completed", conclusion: "skipped", log: "fine" },
		{ id: 70, name: "lint", status: "completed", conclusion: "success", log: "fine" },
		{
			id: 71,
			name: "test",
			status: "completed",
			conclusion: "failure",
			steps: [
				{ name: "Set up job", conclusion: "success" },
				{ name: "just test", conclusion: "failure" },
			],
			log: "﻿2026-11-01T12:03:00.1234567Z running tests\n2026-11-01T12:04:00.1234567Z FAIL queue.test.ts\n",
		},
	],
});

test("a failed merge_group build is commented with its failing job's log and recorded for the fixer", async () => {
	const state = tempDir();
	// The watcher put HEAD back in the queue in an earlier round of the maintainer's pick.
	writeFileSync(
		join(state, "fix-attempt-5.json"),
		JSON.stringify({
			pick: at(1),
			rounds: [{ job: "watch-job-1.json", outcome: "flaky", before: HEAD, after: HEAD, failure: "just test" }],
		}),
	);
	const github = world(
		[
			{
				number: 5,
				head: HEAD,
				enqueues: [
					{ createdAt: at(1), actor: "maintainer" },
					// The App re-enqueuing that head continues the maintainer's pick.
					{ createdAt: at(2), actor: APP },
				],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[failedRun(5, at(3)), { ...failedRun(5, at(6)), id: 8, conclusion: "success", jobs: [] }],
	);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 5 failed_checks fix"]);

	const [comment] = github.comments[5];
	expect(github.comments[5]).toHaveLength(1);
	expect(comment.body).toContain(`removed this pull request at ${HEAD} because its \`merge_group\` build failed`);
	expect(comment.body).toContain("`Check / test`");
	expect(comment.body).toContain("at step `just test`");
	expect(comment.body).toContain("<pre>running tests\nFAIL queue.test.ts</pre>");
	expect(comment.body).not.toContain("lint");
	expect(comment.body).toContain(`<!-- quest land fixer: ${at(1)} removed R1 -->`);

	const removal = readRemoval(state, 5)!;
	expect(removal).toMatchObject({
		event: "R1",
		reason: "failed_checks",
		verdict: "fix",
		head: HEAD,
		pick: { by: "maintainer", at: at(1) },
		jobs: [{ workflow: "Check", name: "test", conclusion: "failure", step: "just test" }],
	});
	expect(removal.failure).toMatchObject({
		plan: { repository: "upstream/project", base: { ref: "main", sha: BUILT } },
		reason: "failed_checks",
	});
	expect(removal.failure!.plan.queue[0]).toMatchObject({ number: 5, head: HEAD, enabledAt: at(1) });
	expect(readFileSync(removal.log, "utf8")).toContain("== Check / test: failure at step just test");
	expect(readFileSync(removal.log, "utf8")).toContain("FAIL queue.test.ts");
});

test("a restart neither repeats nor misses a removal", async () => {
	const state = tempDir();
	const pull: Pull = {
		number: 3,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [{ id: "R1", createdAt: at(2), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
	};
	const github = world([pull]);
	github.now = Date.parse(at(3));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 3 merge_conflict fix"]);
	expect(readRemoval(state, 3)!.failure).toMatchObject({
		reason: "merge_conflict",
		plan: { base: { sha: BASE } },
	});

	// A second daemon, as after a restart, finds nothing new.
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);

	// Removals while the daemon was down, more than a page of them, are each handled once.
	pull.enqueues.push({ createdAt: at(30), actor: "maintainer" });
	pull.removals.push(
		{ id: "R2", createdAt: at(40), reason: "manual", actor: "maintainer" },
		{ id: "R3", createdAt: at(40), reason: "merged", actor: "github-merge-queue" },
		{ id: "R4", createdAt: at(50), reason: "merge_conflict", actor: "github-merge-queue", before: null },
	);
	github.now = Date.parse(at(55));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		"removed 3 manual removed",
		"removed 3 merge_conflict fix",
	]);
	expect(github.comments[3]).toHaveLength(3);
	expect(github.comments[3][1].body).toContain("`maintainer` removed it");
	expect(github.comments[3][1].body).toContain("A person's removal ends the pick");
	expect(readRemoval(state, 3)).toMatchObject({ event: "R4", pick: { at: at(30) } });
	expect(github.requests.some((request) => request.endsWith("/actions/runs"))).toBe(false);

	github.now = Date.parse(at(56));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[3]).toHaveLength(3);
});

test("a removal GitHub shows late, after a newer one, is still handled once", async () => {
	const state = tempDir();
	const pull: Pull = {
		number: 11,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [{ id: "R2", createdAt: at(5), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
	};
	const github = world([pull]);
	github.now = Date.parse(at(6));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 11 merge_conflict fix"]);
	pull.removals.unshift({ id: "R1", createdAt: at(3), reason: "manual", actor: "maintainer" });
	github.now = Date.parse(at(7));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 11 manual removed"]);
	// The record keeps the newer removal.
	expect(readRemoval(state, 11)).toMatchObject({ event: "R2" });
	github.now = Date.parse(at(8));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[11]).toHaveLength(2);
	// Once a removal is out of every later pass's window, it is forgotten.
	github.now = Date.parse(at(5)) + SETTLE + 2 * 60_000;
	await watchPass(REPOSITORY, { state }, deps(github));
	github.now += 60_000;
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).handled).toEqual({});
});

test("a comment already posted before a crash is not posted again", async () => {
	const state = tempDir();
	const github = world([
		{
			number: 4,
			head: HEAD,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(2), reason: "merge_conflict", actor: "github-merge-queue", before: null },
			],
		},
	]);
	await watchPass(REPOSITORY, { state }, deps(github));
	// The daemon died after commenting, before it recorded the removal as handled.
	writeFileSync(join(state, "watch.json"), JSON.stringify({ since: at(0), handled: {} }));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 4 merge_conflict fix"]);
	expect(github.comments[4]).toHaveLength(1);
});

test("a push since the removal ends the pick, and merges and the App's own removals say nothing", async () => {
	const state = tempDir();
	const github = world(
		[
			{
				number: 6,
				head: PUSHED,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
			{
				number: 7,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: APP }],
				removals: [
					{ id: "R2", createdAt: at(2), reason: "manual", actor: APP },
					{ id: "R3", createdAt: at(3), reason: "merged", actor: "github-merge-queue" },
				],
			},
			{
				number: 8,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R4", createdAt: at(2), reason: "queue_cleared", actor: "github-merge-queue" }],
			},
		],
		[failedRun(6, at(3))],
	);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		"removed 6 failed_checks pushed",
		"removed 8 queue_cleared unrecognized",
	]);
	expect(github.comments[6][0].body).toContain(`Its head has moved to ${PUSHED} since`);
	expect(github.comments[6][0].body).toContain("FAIL queue.test.ts");
	expect(readRemoval(state, 6)!.failure).toBeUndefined();
	expect(github.comments[7]).toBeUndefined();
	expect(readRemoval(state, 7)).toBeUndefined();
	expect(github.comments[8][0].body).toContain("because of `queue_cleared`");
	expect(github.comments[8][0].body).toContain("does not recognize this reason");
});

test("a removal whose enqueued head GitHub has not listed waits, then ends the pick unfixed", async () => {
	const state = tempDir();
	const github = world(
		[
			{
				number: 6,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[failedRun(6, at(3))],
	);
	github.unlisted = [6];
	github.now = Date.parse(at(6));
	// Not handled yet: no comment, no record, and the next pass reads it again.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[6]).toBeUndefined();
	expect(readRemoval(state, 6)).toBeUndefined();
	github.now = Date.parse(at(14));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 6 failed_checks unknown"]);
	expect(github.comments[6][0].body).toContain("cannot tell which head entered the queue");
	expect(readRemoval(state, 6)!.failure).toBeUndefined();
});

test("a failed build with no failing job found, or a job with no log, still comments", async () => {
	const state = tempDir();
	const run = failedRun(9, at(3));
	delete run.jobs.find((job) => job.name === "test")!.log;
	const github = world(
		[
			{
				number: 9,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
			{
				number: 10,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R2", createdAt: at(5), reason: "checks_timed_out", actor: "github-merge-queue" }],
			},
		],
		[
			run,
			{
				...failedRun(10, at(2)),
				id: 9,
				conclusion: null,
				jobs: [{ id: 90, name: "build", status: "in_progress", conclusion: null }],
			},
		],
	);
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(github.comments[9][0].body).toContain("GitHub has no log for this job: HTTP 404");
	expect(github.comments[10][0].body).toContain("checks timed out");
	expect(github.comments[10][0].body).toContain("`Check / build` ([job]");
	expect(github.comments[10][0].body).toContain("in_progress.");
	expect(readRemoval(state, 10)).toMatchObject({ verdict: "fix", jobs: [{ conclusion: "in_progress" }] });
	expect(github.requests.filter((request) => request.includes("/actions/jobs/90/logs"))).toEqual([]);
});

test("a build GitHub cancelled past its time limit is its failing job, unless another job failed", async () => {
	const state = tempDir();
	// As on kixel-ai/rind#967: the only job ran into the hour limit, so GitHub reported it cancelled, not failed.
	const timedOut = failedRun(11, at(3));
	timedOut.jobs = [
		{
			id: 80,
			name: "Build",
			status: "completed",
			conclusion: "cancelled",
			steps: [
				{ name: "Set up job", conclusion: "success" },
				{ name: "Check and test", conclusion: "cancelled" },
			],
			log: "2026-11-01T12:03:00.1234567Z cargo test\n2026-11-01T13:03:00.1234567Z Terminate orphan process: pid (1) (cargo)\n",
		},
	];
	// A failing job's fail-fast sibling is cancelled in its wake, and is no cause of its own.
	const sibling = failedRun(12, at(3));
	sibling.jobs.push({ id: 81, name: "slow", status: "completed", conclusion: "cancelled", log: "canceled" });
	const github = world(
		[11, 12].map((number) => ({
			number,
			head: HEAD,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: `R${number}`, createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
		})),
		[timedOut, { ...sibling, id: 8 }],
	);
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(readRemoval(state, 11)).toMatchObject({
		verdict: "fix",
		jobs: [{ name: "Build", conclusion: "cancelled", step: "Check and test" }],
	});
	expect(github.comments[11][0].body).not.toContain("found no failing");
	expect(github.comments[11][0].body).toContain("Terminate orphan process");
	expect(readRemoval(state, 12)!.jobs).toMatchObject([{ name: "test", conclusion: "failure" }]);
	expect(github.requests.filter((request) => request.includes("/actions/jobs/81/logs"))).toEqual([]);
});

test("the first pass reads removals from SETTLE before it, and forgets closed PRs", async () => {
	const state = tempDir();
	const pull: Pull = {
		number: 2,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [
			{ id: "OLD", createdAt: at(1), reason: "manual", actor: "maintainer" },
			{ id: "R1", createdAt: at(20), reason: "manual", actor: "maintainer" },
		],
	};
	const github = world([pull]);
	// The first pass reads back to SETTLE before it: R1, but not OLD.
	github.now = Date.parse(at(20)) + SETTLE - 60_000;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 2 manual removed"]);
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).handled).toHaveProperty("2");
	github.pulls = [];
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).handled).toEqual({});
});

test("an armed pick GitHub never queued is enqueued once ready, only at the head it was armed on", async () => {
	const state = tempDir();
	const armed = (number: number, extra: Partial<Pull> = {}): Pull => ({
		number,
		head: HEAD,
		enqueues: [],
		removals: [],
		armed: at(2),
		...extra,
	});
	const github = world([
		// Its required checks still run: auto-merge waits for them.
		armed(20, { mergeState: "BLOCKED" }),
		// A writer pushed since auto-merge was armed, which ends the pick.
		armed(21, {
			head: PUSHED,
			pushes: [
				{ sha: HEAD, at: at(1) },
				{ sha: PUSHED, at: at(3) },
			],
		}),
		// GitHub queued it once armed; the queue's removal of it is the removal handler's.
		armed(22, { mergeState: "UNSTABLE", enqueues: [{ createdAt: at(2), actor: "maintainer" }] }),
		// Its required checks failed, or it conflicts: it needs /quest-iterate and a new pick.
		armed(23, { mergeState: "BLOCKED" }),
		armed(24, { mergeState: "DIRTY" }),
		// GitHub has not listed the push of its head yet.
		armed(25),
		// In the queue already, or never armed.
		armed(26, { queued: at(3) }),
		// It lacks an approval its base requires, which auto-merge waits for; an admin's enqueue would bypass it.
		armed(28, { reviewDecision: "REVIEW_REQUIRED" }),
		{ number: 27, head: HEAD, enqueues: [], removals: [] },
	]);
	github.unlisted = [25];
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toEqual([]);

	github.pulls[0].mergeState = "HAS_HOOKS";
	github.unlisted = [];
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`enqueued 20 ${HEAD}`,
		`enqueued 25 ${HEAD}`,
	]);
	expect(github.mutations).toEqual([`enqueuePullRequest 20 ${HEAD}`, `enqueuePullRequest 25 ${HEAD}`]);
	// Queued now: nothing more to do.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toHaveLength(2);
});

test("a queued or armed pick whose description holds an unsettled AFK (unsure) decision leaves the queue, once", async () => {
	const state = tempDir();
	const body = "Fix.\n\n## Decisions\n\n- AFK (unsure): kept the old flag - the new one breaks callers\n";
	const github = world([
		{
			number: 40,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			body,
		},
		{ number: 41, head: HEAD, enqueues: [], removals: [], armed: at(2), mergeState: "BLOCKED", body },
		// Settled: /quest-back rewrote the line.
		{
			number: 42,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			body: body.replace("AFK (unsure):", "Maintainer:"),
		},
	]);
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`dequeued 40 ${HEAD} afk-unsure`,
		`disarmed 41 ${HEAD} afk-unsure`,
	]);
	expect(github.mutations).toEqual(["dequeuePullRequest 40", "disablePullRequestAutoMerge 41"]);
	expect(github.comments[40]).toHaveLength(1);
	expect(github.comments[40][0].body).toContain(
		"since its `## Decisions` holds an unsettled `AFK (unsure)` decision. Settle it with /quest-back, then land it again.",
	);
	expect(github.comments[40][0].body).toContain("<!-- quest land: afk_unsure -->");
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toHaveLength(2);
	expect(github.comments[41]).toHaveLength(1);
	expect(github.comments[42]).toBeUndefined();
});

test("a queued or armed pick that draws a required reviewer's finding leaves the queue, once, and is not enqueued again, unless retargeted", async () => {
	const state = tempDir();
	const page = (nodes: object[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
	const finding = {
		reviews: page([
			{
				id: "r1",
				url: "https://github.com/upstream/project/pull/30#pullrequestreview-1",
				author: { __typename: "Bot", login: "rabbit" },
				body: "[P1] Drops the last frame",
				submittedAt: at(3),
				commit: { oid: HEAD },
			},
		]),
	};
	const github = world([
		{
			number: 30,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			activity: finding,
			requiredBy: { [HEAD]: ["rabbit[bot]"] },
		},
		{
			number: 31,
			head: HEAD,
			enqueues: [],
			removals: [],
			armed: at(2),
			mergeState: "BLOCKED",
			activity: finding,
			requiredBy: { [HEAD]: ["rabbit[bot]"] },
		},
		// Retargeted after the list read: another base's watcher owns it now.
		{
			number: 33,
			head: HEAD,
			enqueues: [],
			removals: [],
			armed: at(2),
			base: "release",
			activity: finding,
			requiredBy: { [HEAD]: ["rabbit[bot]"] },
		},
		// The base requires only another account's check, so the reviewer is optional and its finding a suggestion.
		{
			number: 34,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			activity: finding,
			requiredBy: { [HEAD]: ["ci[bot]"] },
		},
		// Nothing holds it.
		{
			number: 32,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
		},
	]);
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`dequeued 30 ${HEAD} 1 signals`,
		`disarmed 31 ${HEAD} 1 signals`,
	]);
	// The dequeue disarmed #30 already, which still gets its comment.
	expect(github.mutations).toEqual(["dequeuePullRequest 30", "disablePullRequestAutoMerge 31"]);
	expect(github.comments[30]).toHaveLength(1);
	expect(github.comments[30][0].body).toContain(
		`taking it out of the queue and disarming its auto-merge, since its head ${HEAD} is held by finding by rabbit[bot]: drops the last frame`,
	);
	expect(github.comments[30][0].body).toContain("<!-- quest land: unanswered_signal -->");
	// Out of the queue and disarmed: the next pass leaves both alone.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toHaveLength(2);
	expect(github.comments[31]).toHaveLength(1);
	expect(github.comments[33]).toBeUndefined();
	expect(github.comments[34]).toBeUndefined();
});

test("a signaled pick leaves the queue even when GitHub refuses its comment, which a later pass posts", async () => {
	const signaled = () =>
		world([
			{
				number: 30,
				head: HEAD,
				enqueues: [{ createdAt: at(2), actor: "maintainer" }],
				removals: [],
				armed: at(2),
				queued: at(2),
				requiredBy: { [HEAD]: ["rabbit[bot]"] },
				activity: {
					reviews: {
						pageInfo: { hasNextPage: false, endCursor: null },
						nodes: [
							{
								id: "r1",
								url: "https://github.com/upstream/project/pull/30#pullrequestreview-1",
								author: { __typename: "Bot", login: "rabbit" },
								body: "[P1] Drops the last frame",
								submittedAt: at(3),
								commit: { oid: HEAD },
							},
						],
					},
				},
			},
		]);
	let state = tempDir();
	let github = signaled();
	github.now = Date.parse(at(4));
	github.refuse = ["#30 quest land watch: ended"];
	const first = await watchPass(REPOSITORY, { state }, deps(github));
	expect(first[0]).toBe(`dequeued 30 ${HEAD} 1 signals`);
	expect(first[1]).toMatch(new RegExp(`^unsaid 30 ${HEAD}: `));
	expect(first).toHaveLength(2);
	expect(github.mutations).toEqual(["dequeuePullRequest 30"]);
	expect(github.comments[30] ?? []).toHaveLength(0);
	// A fast active pass 5s later waits out the 60s retry cooldown before retrying the refused comment.
	github.now += 5_000;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30] ?? []).toHaveLength(0);
	// Out of the queue now; once 60s elapse, the kept comment still goes, once.
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30]).toHaveLength(1);
	expect(github.comments[30][0].body).toContain("<!-- quest land: unanswered_signal -->");
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30]).toHaveLength(1);
	expect(github.mutations).toEqual(["dequeuePullRequest 30"]);

	// A comment GitHub keeps refusing is set aside after three passes spaced at least 60s apart.
	state = tempDir();
	github = signaled();
	github.now = Date.parse(at(4));
	github.refuse = Array(4).fill("#30 quest land watch: ended");
	expect((await watchPass(REPOSITORY, { state }, deps(github)))[1]).toMatch(/^unsaid 30 /);
	github.now += 5_000;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([expect.stringMatching(/^unsaid 30 /)]);
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		expect.stringMatching(/^set aside the signal comment on 30 after 3 refusals: /),
	]);
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30] ?? []).toHaveLength(0);

	// A kept comment whose PR closed is dropped unsaid.
	state = tempDir();
	github = signaled();
	github.now = Date.parse(at(4));
	github.refuse = ["#30 quest land watch: ended"];
	await watchPass(REPOSITORY, { state }, deps(github));
	github.pulls[0].state = "CLOSED";
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	github.pulls[0].state = undefined;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30] ?? []).toHaveLength(0);
});

test("a refused enqueue of an armed pick is reported once and retried, and says nothing when GitHub queued it first", async () => {
	const state = tempDir();
	const github = world([
		{ number: 30, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		{ number: 31, head: HEAD, enqueues: [], removals: [], armed: at(2) },
	]);
	github.now = Date.parse(at(4));
	let refusing = true;
	github.refuseEnqueue = (pull) => {
		if (pull.number === 31) {
			// GitHub moved it first, between the pass's read and its enqueue.
			pull.queued = at(4);
			return "Pull request is already in the merge queue";
		}
		return refusing ? "Pull request is not mergeable" : undefined;
	};
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`refused 30 ${HEAD}: GitHub GraphQL error: Pull request is not mergeable`,
	]);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toEqual([
		`enqueuePullRequest 30 ${HEAD}`,
		`enqueuePullRequest 31 ${HEAD}`,
		`enqueuePullRequest 30 ${HEAD}`,
	]);
	refusing = false;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([`enqueued 30 ${HEAD}`]);
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).refused).toEqual({});
});

test("an armed pick withdrawn, retargeted, or held while the pass reads it is not enqueued", async () => {
	const state = tempDir();
	const github = world([
		{ number: 32, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		{ number: 33, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		{ number: 34, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		// Held when the pass reads it, or once it does.
		{ number: 35, head: HEAD, enqueues: [], removals: [], armed: at(2), labels: ["quest:active"] },
		{ number: 36, head: HEAD, enqueues: [], removals: [], armed: at(2) },
	]);
	github.now = Date.parse(at(4));
	github.onActivity = (pull) => {
		if (pull.number === 32) pull.armed = undefined;
		if (pull.number === 33) pull.base = "release";
		// Disabled and armed again: a new pick, which the next pass weighs on its own.
		if (pull.number === 34) pull.armed = at(3);
		if (pull.number === 36) pull.labels = ["quest:active"];
	};
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toEqual([]);

	// The holds clear with the pick still armed at its head: the next pass enqueues it, with 34's new pick.
	github.onActivity = undefined;
	for (const pull of github.pulls.slice(3)) pull.labels = [];
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`enqueued 34 ${HEAD}`,
		`enqueued 35 ${HEAD}`,
		`enqueued 36 ${HEAD}`,
	]);
});

test("the watcher's tokens ask for writes only with a fixer, and pushes for workflows only when they carry one", () => {
	expect(watchPermissions(false)).toEqual({
		api: {
			contents: "write",
			pull_requests: "write",
			actions: "read",
			merge_queues: "write",
			checks: "read",
			statuses: "read",
		},
	});
	expect(watchPermissions(true)).toEqual({
		api: {
			contents: "write",
			pull_requests: "write",
			actions: "read",
			merge_queues: "write",
			checks: "read",
			statuses: "read",
		},
		push: { contents: "write", pull_requests: "write" },
		pushWorkflows: { contents: "write", pull_requests: "write", workflows: "write" },
		read: { contents: "read" },
	});
});

test("a handback's summary ends at a word, never mid-sentence", () => {
	const long = "the site shell stalled at 'waiting for the big garbage collector lock...' and was interrupted";
	expect(clip(long, 50, ".")).toBe("the site shell stalled at 'waiting for the big…");
	expect(clip("short.", 50, ".")).toBe("short.");
	expect(clip("short", 50, ".")).toBe("short.");
	expect(clip("a".repeat(60), 20)).toBe(`${"a".repeat(19)}…`);
});

/** A job log whose self-hosted runner `runner` warned of a full disk in its job-started hook, then failed before any step. */
const brokenRunner = (runner: string) =>
	[
		"Current runner version: '2.338.2'",
		`Runner name: '${runner}'`,
		"Complete job name: Check / test",
		"A job started hook has been configured by the self-hosted runner administrator",
		"##[group]Run '/nix/store/x-ci-cache-gc.sh/bin/ci-cache-gc.sh'",
		"shell: bash",
		"##[endgroup]",
		"[WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum",
		"##[error]The runner has received a shutdown signal.",
	].join("\n");

test("only a job that failed before any workflow step, with its runner naming why, is a runner failure", () => {
	const job = (log: string) => ({ workflow: "Check", name: "test", log });
	expect(runnerFailure([job(brokenRunner("ci-1"))])).toEqual({
		runner: "ci-1",
		failure: "Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum",
	});
	expect(runnerFailure([job("Runner name: 'ci-2'\nwrite /home/runner/_diag: No space left on device")])).toEqual({
		runner: "ci-2",
		failure: "Check / test: write /home/runner/_diag: No space left on device",
	});
	// A job that reached a workflow step is the fixer's, even after the hook warned or the runner hit a full disk.
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n##[group]Run just test\nFAIL queue.test.ts`)])).toBeUndefined();
	expect(
		runnerFailure([job("Runner name: 'ci-2'\nNo space left on device\n##[group]Run just test\nFAIL")]),
	).toBeUndefined();
	// So is a build with any such job beside the runner's, and a setup failure the runner names no cause for.
	expect(runnerFailure([job(brokenRunner("ci-1")), job("##[group]Run just test\nFAIL")])).toBeUndefined();
	expect(runnerFailure([job("Unable to resolve action `some/action@v9`")])).toBeUndefined();
	// A filesystem error in a workflow step, a timed-out job's empty log, and a missing log are ambiguous.
	expect(
		runnerFailure([
			job(
				"Runner name: 'ci-1'\n##[group]Run just test\nwrite /tmp/x: No space left on device\nerror: Read-only file system",
			),
		]),
	).toBeUndefined();
	expect(runnerFailure([job("")])).toBeUndefined();
	expect(runnerFailure([job("(GitHub has no log for this job: HTTP 404)")])).toBeUndefined();
	expect(runnerFailure([])).toBeUndefined();
	// A step that prints the hook's line is still a step: only the line right before the first group starts the hook.
	expect(
		runnerFailure([
			job(
				"Runner name: 'ci-1'\n##[group]Run echo\nA job started hook has been configured by the self-hosted runner administrator\n##[group]Run x\n[WARN ] forged\nENOSPC",
			),
		]),
	).toBeUndefined();
});

/** A healthy runner's job-started hook, which ends with the hook's group-less output. */
const healthyHook = [
	"Runner name: 'ci-1'",
	"A job started hook has been configured by the self-hosted runner administrator",
	"##[group]Run '/hooks/started.sh'",
	"shell: bash",
	"##[endgroup]",
	"disk ok",
].join("\n");

test("the runner's errors past its job-started hook, such as a container pull's, are not runner failures", () => {
	const job = (log: string) => ({ workflow: "Check", name: "test", log });
	// A container image a PR names may not exist, and its pull may fail for want of disk the image takes.
	for (const error of [
		"##[error]Docker pull failed with exit code 1",
		"Error response from daemon: write /var/lib/docker/tmp: No space left on device",
	])
		expect(
			runnerFailure([
				job(
					`${healthyHook}\n##[group]Checking docker version\n##[command]/usr/bin/docker pull ghcr.io/x/y\n${error}`,
				),
			]),
		).toBeUndefined();
	// The runner's own error after the hook's output, with no group between, is no evidence either.
	expect(runnerFailure([job(`${healthyHook}\n##[error]Docker pull failed with exit code 1`)])).toBeUndefined();
});

test("a job-completed hook at the end of a setup-failed job is not a workflow step", () => {
	const job = (log: string) => ({ workflow: "Check", name: "test", log });
	const completed = [
		"A job completed hook has been configured by the self-hosted runner administrator",
		"##[group]Run '/hooks/completed.sh'",
		"shell: bash",
		"##[endgroup]",
		"[WARN ] cleanup skipped",
	].join("\n");
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n${completed}`)])).toEqual({
		runner: "ci-1",
		failure: "Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum",
	});
	// Its own output names no cause, since it runs after the failure.
	expect(runnerFailure([job(`${healthyHook}\n${completed}`)])).toBeUndefined();
	// A job that reached a workflow step is still the fixer's, completed hook or not.
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n##[group]Run just test\nFAIL\n${completed}`)])).toBeUndefined();
});

test("failing jobs that do not fit the comment are counted instead", () => {
	expect(jobsSection(["a".repeat(50), "b".repeat(50)], 1000)).toBe("a".repeat(50) + "b".repeat(50));
	const cut = jobsSection(["a".repeat(500), "b".repeat(500), "c"], 800);
	expect(cut).toBe(`${"a".repeat(500)}\n\n2 more failing jobs do not fit in this comment.`);
	expect(cut.length).toBeLessThanOrEqual(800);
});

test("a round is told the most recently seen flaky tests not yet disabled, within what the fixer reads", () => {
	const state = tempDir();
	const checkout = tempDir();
	mkdirSync(join(checkout, ".git"));
	const root = initRepository();
	mkdirSync(join(root, "quest/m0"), { recursive: true });
	writeFileSync(join(root, "quest/m0/README.md"), "# M0\n\n## Goal\n\nWork.\n");
	execFileSync("git", ["-C", root, "add", "-A"]);
	execFileSync("git", ["-C", root, "commit", "-q", "-m", "tree"]);
	// Long-lived flakes that never got a valid disable keep collecting verdicts.
	const tests: FlakyTest[] = Array.from({ length: 200 }, (_, index) => ({
		failure: `just test: flaky_${index}`,
		quest: `quest/m0/flaky/flaky-${index}.md`,
		verdicts: Array.from({ length: 30 }, (_, round) => ({
			job: `watch-job-${index}-${round}.json`,
			number: round + 1,
			at: at(index),
			jobs: [`https://github.com/upstream/project/actions/runs/${index}/job/${round}`],
		})),
	}));
	tests[0].disable = {
		head: HEAD,
		base: { ref: "main", sha: BASE },
		quest: "quest/m0/flaky/x.md",
		attribution: "Codex",
	};
	saveFlaky(state, tests);
	writeKnownFlaky(state, checkout, root, "HEAD");
	const text = readFileSync(join(checkout, ".git", FLAKY_INPUT), "utf8");
	expect(text.length).toBeLessThan(100_000);
	const known = JSON.parse(text) as KnownFlaky[];
	expect(known[0]).toMatchObject({ failure: "just test: flaky_199", quest: "quest/m0/flaky/flaky-199.md" });
	expect(known.every((item) => item.jobs.length === RECENT)).toBe(true);
	expect(known.some((item) => item.failure === "just test: flaky_0")).toBe(false);
});

test("a flaky test's follow-up quest goes in the base's first milestone in path order, and nowhere without one", () => {
	const root = initRepository();
	const commit = (files: Record<string, string>) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(join(root, path, ".."), { recursive: true });
			writeFileSync(join(root, path), text);
		}
		execFileSync("git", ["-C", root, "add", "-A"]);
		execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "tree"]);
		return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	};
	const readme = "# M\n\n## Goal\n\nWork.\n";
	const round = (sha: string, failure: string, extra: { quest?: string; disable?: string } = {}) => ({
		job: `job-${failure}-${extra.quest}.json`,
		number: 5,
		dropped: at(1),
		jobs: [],
		base: { ref: "main", sha },
		checkout: root,
		failure,
		result: {
			number: 5,
			action: "requeue" as const,
			reason: "healthy; flaky test",
			cause: "flaky" as const,
			...extra,
		},
		attribution: "Claude",
	});
	const state = tempDir();
	const none = commit({ "quest/README.md": readme, "quest/notes.md": "# [S] Loose\n\n## Goal\n\nG.\n" });
	expect(firstMilestone(root, none)).toBeNull();
	expect(recordFlaky(root, state, round(none, "just test: render_timeout"))).toEqual([
		"flaky unfiled 5: the base keeps no milestone under quest/",
	]);
	expect(readFlaky(state)).toMatchObject([{ failure: "just test: render_timeout", verdicts: [{ number: 5 }] }]);
	expect(readFlaky(state)[0].quest).toBeUndefined();

	const named = commit({
		"quest/m10/README.md": readme,
		"quest/m9/README.md": readme,
		"quest/0.23.0/README.md": readme,
		"quest/0.22.x/README.md": readme,
		"quest/0.22.x/epic/README.md": readme,
	});
	expect(firstMilestone(root, named)).toBe("quest/0.22.x");
	expect(recordFlaky(root, state, round(named, "just test: render_timeout"))).toEqual([]);
	expect(readFlaky(state)[0].quest).toBe("quest/0.22.x/flaky/render-timeout.md");
	execFileSync("git", ["-C", root, "rm", "-q", "-r", "quest/0.22.x", "quest/0.23.0"]);
	const retired = commit({});
	expect(firstMilestone(root, retired)).toBe("quest/m9");
	// Its milestone retired before a disable, the pending test moves, refusing the disable whose skip names the old path.
	const old = { quest: "quest/0.22.x/flaky/render-timeout.md", disable: "a".repeat(40) };
	expect(recordFlaky(root, state, round(retired, "render_timeout", old))).toEqual([
		"disable refused 5: its quest moved to quest/m9/flaky/render-timeout.md",
	]);
	expect(readFlaky(state)[0].quest).toBe("quest/m9/flaky/render-timeout.md");
	// A round's known tests are moved off a retired milestone before its fixer is told them.
	execFileSync("git", ["-C", root, "rm", "-q", "-r", "quest/m9"]);
	const checkout = tempDir();
	mkdirSync(join(checkout, ".git"));
	writeKnownFlaky(state, checkout, root, commit({}));
	expect(JSON.parse(readFileSync(join(checkout, ".git", FLAKY_INPUT), "utf8"))).toMatchObject([
		{ quest: "quest/m10/flaky/render-timeout.md" },
	]);
	expect(readFlaky(state)[0].quest).toBe("quest/m10/flaky/render-timeout.md");
});

test("the merge branch is quest.toml's [repo] merge, read alone so another release's manifest still names it", () => {
	const root = initRepository();
	const commit = (text: string | null) => {
		if (text === null) rmSync(join(root, "quest.toml"), { force: true });
		else writeFileSync(join(root, "quest.toml"), text);
		execFileSync("git", ["-C", root, "add", "-A"]);
		execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "tree"]);
		return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	};
	expect(mergeBranch(root, commit(null))).toBe("main");
	expect(mergeBranch(root, commit("[repo]\nshell = []\n"))).toBe("main");
	// Keys and tables this release does not know leave [repo] merge readable.
	expect(mergeBranch(root, commit('[repo]\nmerge = "trunk"\nfuture = 1\n[tests.a]\nbogus = true\n'))).toBe("trunk");
	expect(mergeBranch(root, commit("[repo]\nmerge = 1\n"))).toBeNull();
	expect(mergeBranch(root, commit("[repo\n"))).toBeNull();
});

const bin = fileURLToPath(new URL("../packages/cli/src/bin.ts", import.meta.url));
const bunfig = fileURLToPath(new URL("../bunfig.toml", import.meta.url));

/** The launch quest, which every quest the PRs plan or finish blocks: the list they all edit. */
const LAUNCH = (entries: string[]) =>
	`# [S] Launch\n\n## Goal\n\nLaunch.\n\n## Required\n\n${entries.map((entry) => `- [${entry}](/quest/m0/${entry}.md)`).join("\n")}\n`;

/** github.com's `upstream/project` on disk: main, and each PR's branch `branch-<n>`, also at `refs/pull/<n>/head`. */
function upstream() {
	const dir = tempDir();
	const hub = join(dir, "github");
	const origin = initRepository(join(hub, "upstream", "project.git"), { bare: true });
	const work = initRepository(join(dir, "work"));
	const commit = (files: Record<string, string | null>, message: string) => {
		for (const [path, content] of Object.entries(files)) {
			if (content === null) {
				rmSync(join(work, path));
				continue;
			}
			mkdirSync(join(work, path, ".."), { recursive: true });
			writeFileSync(join(work, path), content);
		}
		git(work, "add", ".");
		git(work, "commit", "--quiet", "-m", message);
		return git(work, "rev-parse", "HEAD");
	};
	commit(
		{
			".gitattributes": "quest/** merge=quest\n",
			"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nA milestone.\n",
			"quest/m0/launch.md": LAUNCH(["a"]),
			"quest/m0/a.md": "# [S] A\n\n## Goal\n\nA.\n",
			"code.txt": "one\ntwo\nthree\n",
		},
		"base",
	);
	git(work, "push", "--quiet", origin, "HEAD:refs/heads/main");
	const main = () => git(origin, "rev-parse", "refs/heads/main");
	return {
		hub,
		origin,
		main,
		/** Open PR `number` on main as it is now, deleting each file given as null. Returns its head. */
		pull(number: number, files: Record<string, string | null>): string {
			// The base may have moved on in the origin alone.
			git(work, "fetch", "--quiet", origin, "refs/heads/main");
			git(work, "checkout", "--quiet", "-B", `branch-${number}`, main());
			const head = commit(files, `PR ${number}`);
			git(
				work,
				"push",
				"--quiet",
				origin,
				`${head}:refs/heads/branch-${number}`,
				`${head}:refs/pull/${number}/head`,
			);
			return head;
		},
		/** A writer's push to PR `number`. */
		push(number: number, files: Record<string, string>): string {
			git(
				work,
				"checkout",
				"--quiet",
				"-B",
				`branch-${number}`,
				git(origin, "rev-parse", `refs/heads/branch-${number}`),
			);
			const head = commit(files, `more of PR ${number}`);
			git(work, "push", "--quiet", origin, `${head}:refs/heads/branch-${number}`);
			return head;
		},
		/** Land something else on main, deleting each file given as `null`. Returns the new base. */
		advance(files: Record<string, string | null>): string {
			git(work, "checkout", "--quiet", "-B", "main", main());
			const head = commit(files, "advance main");
			git(work, "push", "--quiet", origin, "HEAD:refs/heads/main");
			return head;
		},
	};
}

/**
 * A fixer wrapper that runs `<tools>/round-<n>`, the test's script for the PR's next round, in the
 * fixer's checkout, recording each call's arguments and effort in `<tools>/calls`.
 */
function fixer(): {
	wrapper: string;
	tools: string;
	round: (number: number, script: string) => void;
	calls: () => string[];
} {
	const tools = tempDir();
	const wrapper = track(join(tools, "wrapper"));
	writeFileSync(
		wrapper,
		`#!/bin/sh
set -eu
[ "$#" = 2 ]
printf '%s %s %s\\n' "$QUEST_LAND_FIXER_EFFORT" "$1" "$2" >> '${tools}/calls'
. '${tools}/round-'"$2"
`,
		{ mode: 0o755 },
	);
	return {
		wrapper,
		tools,
		round: (number, script) => writeFileSync(join(tools, `round-${number}`), script),
		calls: () =>
			existsSync(join(tools, "calls")) ? readFileSync(join(tools, "calls"), "utf8").trim().split("\n") : [],
	};
}

/** A fixer round that commits `file` on the PR's branch and reports it fixed, naming `failure`. */
const fixScript = (file: string, failure = "just test: queue.test.ts") => `git checkout -q "pr-$2"
printf 'fixed\\n' > '${file}'
git add '${file}'
git commit -qm 'mechanical fix'
printf '[{"number":%s,"action":"fixed","head":"%s","reason":"add the missing file","failure":"${failure}"}]' "$2" "$(git rev-parse HEAD)" > quest-land-result.json
`;
/** A fixer round that requeues the PR unchanged for `cause`, naming `failure`. */
const requeueScript = (cause?: string, failure = "just test: render_timeout") =>
	`printf '[{"number":%s,"action":"requeue","reason":"healthy","failure":"${failure}"${cause ? `,"cause":"${cause}"` : ""},"comment":"render_timeout timed out under load."}]' "$2" > quest-land-result.json
`;
const flakyScript = requeueScript("flaky");

/** Wait for `count` fixer jobs to have exited. */
async function exited(state: string, count = 1): Promise<void> {
	for (let tries = 0; tries < 3000; tries++) {
		if (readdirSync(state).filter((name) => /^watch-job-.*\.json\.exit$/.test(name)).length >= count) return;
		await pause(10);
	}
	throw new Error("the fixer never exited");
}

// The fixer, like the daemon, needs Linux process identities.
describe.skipIf(process.platform === "win32")("the watcher's land fixer", () => {
	beforeEach(() => {
		// The merge driver runs `quest resolve` from PATH, as on the host.
		const tools = tempDir();
		writeFileSync(join(tools, "quest"), `#!/bin/sh\nexec bun --config='${bunfig}' '${bin}' "$@"\n`);
		chmodSync(join(tools, "quest"), 0o755);
		stubEnv("PATH", `${tools}:${process.env.PATH}`);
	});

	function setup(jobs = 2) {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const fix = fixer();
		const context: FixContext = {
			root,
			fixer: fix.wrapper,
			jobs,
			effort: "high",
			tags: ["deploy-*"],
			branches: ["release"],
			timeout: 60,
			token: async () => "token",
			read: readRemote,
		};
		return { repo, state, fix, context };
	}

	test("a failed build is fixed and re-enqueued, and the same failure right after the fix is handed back", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const head = repo.pull(5, { "feature.txt": "new\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
			],
			body: "A feature.\n\n## Review\n\nreviewed by Codex (head x)\n",
		};
		const github = { ...world([pull], [failedRun(5, at(3), base)]), origin: repo.origin };
		github.now = Date.parse(at(6));
		// The PR's own CI on its head: a failing optional job, a passing required check, a failing status, one still running.
		const actions = (workflow: string) => ({
			app: { slug: "github-actions" },
			workflowRun: { workflow: { name: workflow } },
		});
		github.checks = {
			[head]: [
				{
					__typename: "CheckRun",
					name: "test",
					status: "COMPLETED",
					conclusion: "FAILURE",
					detailsUrl: "https://github.com/upstream/project/actions/runs/9/job/90",
					databaseId: 90,
					isRequired: false,
					checkSuite: actions("Check"),
				},
				{
					__typename: "CheckRun",
					name: "Queue",
					status: "COMPLETED",
					conclusion: "SKIPPED",
					detailsUrl: "https://github.com/upstream/project/actions/runs/9/job/91",
					databaseId: 91,
					isRequired: true,
					checkSuite: actions("Queue"),
				},
				{
					__typename: "StatusContext",
					context: "ci/external",
					state: "FAILURE",
					targetUrl: "https://ci.example/5",
					description: "2 tests failed",
					isRequired: false,
				},
				{
					__typename: "CheckRun",
					name: "bench",
					status: "IN_PROGRESS",
					conclusion: null,
					detailsUrl: null,
					databaseId: 92,
					isRequired: false,
					checkSuite: { app: { slug: "other-ci" }, workflowRun: null },
				},
			],
		};
		github.checkLogs = {
			90: `\uFEFF2026-11-01T12:02:00.1234567Z ${"x".repeat(30_000)}\n2026-11-01T12:02:01.1234567Z FAIL pr.test.ts\n`,
		};
		// The checkout gets GitHub's matching tags, without one GitHub deleted or one the pattern misses.
		git(repo.origin, "tag", "deploy-1", base);
		git(repo.origin, "tag", "other-1", base);
		git(context.root, "fetch", "--quiet", repo.origin, `${base}:refs/tags/deploy-0`);
		// It gets the matching branches as `origin/<branch>`, and the base it builds on as `origin/main`. The other
		// tests run with `release` absent from GitHub, which matches nothing.
		git(repo.origin, "update-ref", "refs/heads/release", head);
		git(repo.origin, "update-ref", "refs/heads/release-next", head);
		fix.round(
			5,
			`git tag -l > '${fix.tools}/tags'\ngit for-each-ref --format='%(refname) %(objectname)' refs/remotes > '${fix.tools}/remotes'\n${fixScript("fixed.txt")}`,
		);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"fixing 5",
		]);
		expect(github.comments[5][0].body).toContain("The land fixer works on it in the background");
		await exited(state);
		expect(readFileSync(join(fix.tools, "tags"), "utf8")).toBe("deploy-1\n");
		expect(readFileSync(join(fix.tools, "remotes"), "utf8")).toBe(
			`refs/remotes/origin/main ${base}\nrefs/remotes/origin/release ${head}\n`,
		);
		// The wrapper got the removal's full log followed by the PR's own checks, the PR, and the effort.
		const [call] = fix.calls();
		const [effort, input, number] = call.split(" ");
		expect([effort, number]).toEqual(["high", "5"]);
		expect(input).not.toBe(readRemoval(state, 5)!.log);
		const text = readFileSync(input, "utf8");
		expect(text.startsWith(readFileSync(readRemoval(state, 5)!.log, "utf8").trimEnd())).toBe(true);
		expect(text).toContain("FAIL queue.test.ts");
		const own = text.slice(text.indexOf(`== The pull request's own checks on ${head} ==`));
		expect(own.split("\n").slice(2, 6)).toEqual([
			"failure optional Check / test (https://github.com/upstream/project/actions/runs/9/job/90)",
			"skipped required Queue / Queue (https://github.com/upstream/project/actions/runs/9/job/91)",
			"failure optional ci/external (https://ci.example/5): 2 tests failed",
			"in_progress optional bench (no URL)",
		]);
		// Only the failing Actions job's log is read, cleaned and cut to its end.
		expect(own).toContain(
			"== Check / test: failure (https://github.com/upstream/project/actions/runs/9/job/90), the end of its log ==\n…",
		);
		expect(own.trimEnd().endsWith("\nFAIL pr.test.ts")).toBe(true);
		expect(own).not.toContain("2026-11-01T12:02");
		expect(own.length).toBeLessThan(CHECK_LOG + 1_000);
		expect(github.requests.filter((request) => request.includes("/actions/jobs/9"))).toEqual([
			"GET /repos/upstream/project/actions/jobs/90/logs",
		]);

		github.now = Date.parse(at(10));
		// GitHub takes the head back but loses its response and fails the confirmation read: the round may be queued, so it is
		// retried rather than handed back, and finds its own enqueue.
		github.dropEnqueueReply = true;
		github.unreadable = (pull) => pull.queued !== undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		// A session takes it now: the head GitHub already took back stays queued, and the retry waits 60s.
		pull.labels = ["quest:active"];
		github.now += IDLE_DELAY;
		// Then GitHub refuses the outcome comment once: the round stays requeued, and only its comment is retried after 60s.
		github.refuse = ["re-enqueued this pull request"];
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		github.now += 5_000;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		github.now += IDLE_DELAY;
		const [line] = await watchPass(REPOSITORY, { state }, deps(github), context);
		const fixed = git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(line).toBe(`requeued 5 ${fixed}`);
		pull.labels = undefined;
		expect(git(repo.origin, "rev-parse", `${fixed}^`)).toBe(head);
		expect(github.mutations).toEqual([`enqueuePullRequest 5 ${fixed}`]);
		expect(pull.body).toContain(`mechanical fix by Claude: \`add the missing file\` (head ${fixed})`);
		expect(github.comments[5].at(-1)!.body).toContain(
			`re-enqueued this pull request at ${fixed}, at the back of the merge queue`,
		);
		expect(history(state, 5)).toMatchObject({
			pick: at(1),
			rounds: [{ outcome: "fixed", before: head, after: fixed, failure: "just test: queue.test.ts" }],
		});
		// The job and its checkout are gone; the fixer's output log stays for diagnosis.
		expect(readdirSync(state).filter((name) => /^watch-job-.*\.json$|^fix-(?!attempt-)/.test(name))).toEqual([]);
		expect(readdirSync(state).filter((name) => name.endsWith(".json.log"))).toHaveLength(1);

		// The fixed head fails the same way: the App's re-enqueue continues the maintainer's pick, and the
		// fixer's second fix of the same failure is a repeat, handed back unpublished.
		pull.queued = undefined;
		pull.removals.push({
			id: "R2",
			createdAt: at(20),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before: fixed,
		});
		github.runs.push({ ...failedRun(5, at(15), base), id: 8, head_sha: "f".repeat(40) });
		github.now = Date.parse(at(21));
		fix.round(5, fixScript("again.txt"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"fixing 5",
		]);
		expect(readRemoval(state, 5)!.pick).toEqual({ by: "maintainer", at: at(1) });
		await exited(state);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(fixed);
		expect(github.mutations).toHaveLength(1);
		const handback = github.comments[5].at(-1)!.body;
		expect(handback).toContain("stop rule (repeated failure)");
		expect(handback).toContain("<!-- quest land: failed_checks -->");
		expect(history(state, 5)!.rounds.map((round) => round.outcome)).toEqual(["fixed", "handback"]);
		expect(history(state, 5)!.rounds[1].rule).toBe("repeated");
	});

	test("a fix queued without its finding still carries the dropped head's, and leaves the queue once one arrives", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const head = repo.pull(5, { "feature.txt": "new\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
			],
		};
		const github = { ...world([pull], [failedRun(5, at(3), base)]), origin: repo.origin };
		github.now = Date.parse(at(6));
		fix.round(5, fixScript("fixed.txt"));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		await exited(state);
		github.now = Date.parse(at(10));
		const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${fixed()}`]);
		// Queued at the fix, however it got there, a finding on the head it replaced still holds it.
		pull.activity = {
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: "https://github.com/upstream/project/pull/5#pullrequestreview-1",
						author: { __typename: "Bot", login: "rabbit" },
						body: "[P1] Drops the last frame",
						submittedAt: at(11),
						commit: { oid: head },
					},
				],
			},
		};
		pull.requiredBy = { [head]: ["rabbit[bot]"] };
		github.now = Date.parse(at(12));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			`dequeued 5 ${fixed()} 1 signals`,
		]);
		expect(github.mutations.at(-1)).toBe("dequeuePullRequest 5");
		// The fix carries the dropped head, and ending the pick, as a hold or a person's removal does, leaves it.
		expect(carriedBy(state, 5, fixed())?.heads).toEqual([head]);
		endPick(state, 5, history(state, 5)!.pick);
		expect(history(state, 5)).toBeUndefined();
		expect(carriedBy(state, 5, fixed())?.heads).toEqual([head]);
	});

	test("a fix that edits a protected path is handed back unpushed", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const head = repo.pull(5, { "feature.txt": "new\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
			],
		};
		const github = { ...world([pull], [failedRun(5, at(3), base)]), origin: repo.origin };
		github.now = Date.parse(at(6));
		fix.round(5, fixScript("flake.nix"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"fixing 5",
		]);
		await exited(state);
		github.now = Date.parse(at(10));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(head);
		expect(github.mutations).toEqual([]);
		const handback = github.comments[5].at(-1)!.body;
		expect(handback).toContain("off-limits fixer edit");
	});

	test("a fixed head whose PR touches a protected path is pushed but waits for a review", async () => {
		const cases = [
			{
				body: "",
				file: "fixed.txt",
				why: "it changes .github/workflows/ci.yml, which is protected: workflows run with the repository's secrets",
			},
		];
		for (const { body, file, why } of cases) {
			const { repo, state, fix, context } = setup();
			const base = repo.main();
			const head = repo.pull(5, { ".github/workflows/ci.yml": "new\n" });
			const pull: Pull = {
				number: 5,
				head,
				body,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
				],
			};
			const github = { ...world([pull], [failedRun(5, at(3), base)]), origin: repo.origin };
			github.now = Date.parse(at(6));
			fix.round(5, fixScript(file));
			await watchPass(REPOSITORY, { state }, deps(github), context);
			await exited(state);
			github.now = Date.parse(at(10));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
			const fixed = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			expect(fixed).not.toBe(head);
			expect(github.mutations).toEqual([]);
			const handback = github.comments[5].at(-1)!.body;
			expect(handback).toContain(
				`${fixed} needs a review of its own, since ${why}, and no quest review status covers it (GitHub lists none on ${fixed}); ${fixed} is not `,
			);
			// The fixer's own edit is no `quest check --fix` replay on the reviewed head.
			expect(handback).toContain(` replayed on ${head}. Recommendation`);
			expect(handback).toContain("Recommendation: run /quest-review on its head before picking it again.");
			expect(handback).toContain("<!-- quest land: unreviewed -->");
			// The handback only paused the pick: its fixed round stays, so the stop rules still see it.
			expect(history(state, 5)).toMatchObject({ pick: at(1), paused: fixed, rounds: [{ outcome: "fixed" }] });

			// After its review, the maintainer enqueues the same head again, and it fails the same way: the pick goes on,
			// and the repeat reaches the maintainer instead of another fixer round.
			pull.enqueues.push({ createdAt: at(20), actor: "maintainer" });
			pull.removals.push({
				id: "R2",
				createdAt: at(25),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: fixed,
			});
			github.runs.push({ ...failedRun(5, at(22), base), id: 8, head_sha: "f".repeat(40) });
			github.now = Date.parse(at(26));
			fix.round(5, fixScript("again.txt"));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 5 failed_checks fix",
				"fixing 5",
			]);
			expect(readRemoval(state, 5)!.pick).toEqual({ by: "maintainer", at: at(1) });
			await exited(state);
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
			expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(fixed);
			expect(github.comments[5].at(-1)!.body).toContain("stop rule (repeated failure)");
			expect(history(state, 5)!.rounds.map((round) => round.outcome)).toEqual(["fixed", "handback"]);
		}
	});

	test("a protected head requeued unchanged counts its newest quest review status, and a handback names the one it rejects", async () => {
		for (const newest of ["success", "failure"] as const) {
			const { repo, state, fix, context } = setup();
			const base = repo.main();
			const earlier = repo.pull(5, { ".github/workflows/ci.yml": "old\n" });
			const head = repo.push(5, { ".github/workflows/ci.yml": "new\n" });
			const pull: Pull = {
				number: 5,
				head,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
				],
			};
			const github = { ...world([pull], [failedRun(5, at(3), base)]), origin: repo.origin };
			const target = reviewTarget(
				{ owner: "upstream", repo: "project" },
				git(repo.origin, "merge-base", "refs/heads/main", head),
				head,
			);
			const status = (state: string, outcome: string, minute: number) => ({
				state,
				description: `Review: ${outcome}`,
				targetUrl: target,
				createdAt: at(minute),
				creator: { __typename: "User", login: "maintainer" },
			});
			// A pass sets a failure first while its review is unstored, then the success; a later round may fail it.
			github.reviews = {
				[head]:
					newest === "success"
						? [status("FAILURE", "passed, unrecorded", -2), status("SUCCESS", "passed", -1)]
						: [status("SUCCESS", "passed", -2), status("FAILURE", "findings open", -1)],
				// A newer pass bound to another diff counts for neither, and the handback, past 500 characters, says why.
				[earlier]: [status("SUCCESS", "passed", 0)],
			};
			github.now = Date.parse(at(6));
			fix.round(5, requeueScript("flaky"));
			await watchPass(REPOSITORY, { state }, deps(github), context);
			await exited(state);
			github.now = Date.parse(at(10));
			if (newest === "success") {
				expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${head}`]);
				continue;
			}
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
			expect(github.comments[5].at(-1)!.body).toContain(
				`${head} needs a review of its own, since it changes .github/workflows/ci.yml, which is protected: workflows run with the repository's secrets, and the quest review status on ${head}, the newest on its diff, is failure: Review: findings open (the quest review status on ${earlier} attests another diff than main's, from ${base}: ${target}); ${head} is not `,
			);
			expect(github.comments[5].at(-1)!.body).toContain(
				` replayed on ${earlier}. Recommendation: run /quest-review on its head before picking it again.`,
			);
		}
	});

	test("a fix that only replays quest check --fix on a reviewed protected head carries its review", async () => {
		const misleveled = "# [S] One\n\n## Goal\n\nOne.\n\n### Waiting\n\n- Maintainer: pick the name\n";
		for (const extra of [false, true]) {
			const { repo, state, fix, context } = setup();
			repo.advance({ "quest/one.md": misleveled });
			const base = repo.main();
			const head = repo.pull(5, { ".github/workflows/ci.yml": "new\n" });
			const pull: Pull = {
				number: 5,
				head,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
				],
			};
			const github = { ...world([pull], [failedRun(5, at(3), base)]), origin: repo.origin };
			const target = reviewTarget(
				{ owner: "upstream", repo: "project" },
				git(repo.origin, "merge-base", "refs/heads/main", head),
				head,
			);
			github.reviews = {
				[head]: [
					{
						state: "SUCCESS",
						description: "Review: passed",
						targetUrl: target,
						createdAt: at(0),
						creator: { __typename: "User", login: "maintainer" },
					},
				],
			};
			github.now = Date.parse(at(6));
			// The fixer promotes the heading as quest check --fix does, and with `extra`, edits a line of its own too.
			const promoted = misleveled.replace("### Waiting", "## Waiting") + (extra ? "\nMore.\n" : "");
			fix.round(
				5,
				fixScript("quest/one.md").replace("printf 'fixed\\n'", `printf '${promoted.replaceAll("\n", "\\n")}'`),
			);
			await watchPass(REPOSITORY, { state }, deps(github), context);
			await exited(state);
			github.now = Date.parse(at(10));
			const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (extra) {
				expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
				expect(github.comments[5].at(-1)!.body).toContain(`${fixed()} is not`);
				continue;
			}
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${fixed()}`]);
			expect(github.comments[5].at(-1)!.body).toContain(
				`on ${head} byte for byte, so that commit's quest review covers it`,
			);

			// Its regenerated head can still carry the review after a base-caused queue drop and a base advance.
			const regenerated = fixed();
			pull.queued = undefined;
			pull.removals.push({
				id: "R2",
				createdAt: at(12),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: regenerated,
			});
			github.runs.push({ ...failedRun(5, at(11), base), id: 25 });
			fix.round(5, requeueScript("base"));
			github.now = Date.parse(at(13));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("fixing 5");
			await exited(state);
			github.now = Date.parse(at(14));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`parked 5 ${base}`]);
			repo.advance({ "heal.txt": "fixed\n" });
			github.now = Date.parse(at(15));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				`requeued 5 ${regenerated}`,
			]);
			expect(github.comments[5].at(-1)!.body).toContain(
				`on ${head} byte for byte, so that commit's quest review covers it`,
			);
		}
	});

	/** A base whose `nix/hash` its `[land.generated]` command derives from `lock`. */
	const GENERATED = {
		"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash"]\n',
		lock: "1\n",
		"nix/hash": "1\n",
	};
	/** A fixer round that runs a generate pass through `quest land fix`, as the host's wrapper does, else `script`. */
	const generateScript = (script: string) => `if [ -f .git/quest-land-generate.json ]; then
	quest land fix "$1" "$2"
	exit
fi
${script}`;
	/** PR 5's passing `quest review` status on `head`, as a writer sets it. */
	function reviewed(repo: ReturnType<typeof upstream>, head: string) {
		const target = reviewTarget(
			{ owner: "upstream", repo: "project" },
			git(repo.origin, "merge-base", "refs/heads/main", head),
			head,
		);
		return {
			[head]: [
				{
					state: "SUCCESS",
					description: "Review: passed",
					targetUrl: target,
					createdAt: at(0),
					creator: { __typename: "User", login: "maintainer" },
				},
			],
		};
	}

	test("a conflict only in [land.generated] files is regenerated with no agent, and the PR's review carries", async () => {
		const { repo, state, fix, context } = setup();
		repo.advance(GENERATED);
		const head = repo.pull(5, {
			lock: "2\n",
			"nix/hash": "2\n",
			// Protected, so only the carried review lands it.
			".github/workflows/ci.yml": "new\n",
			// The PR's own command never runs: only the base's manifest counts.
			"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "echo pwned > nix/hash"]\n',
		});
		const base = repo.advance({ "nix/hash": "base\n", "other.txt": "base\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "merge_conflict", actor: "github-merge-queue", before: head },
			],
			mergeState: "BLOCKED",
		};
		const github = { ...world([pull]), origin: repo.origin };
		github.reviews = reviewed(repo, head);
		github.now = Date.parse(at(6));
		fix.round(5, generateScript("exit 1"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 merge_conflict fix",
			"generating 5",
		]);
		await exited(state);
		github.now = Date.parse(at(10));
		const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${fixed()}`]);
		// The watcher's own commit merges the base into the reviewed head, regenerated from the merged lockfile.
		expect(git(repo.origin, "rev-parse", `${fixed()}^1`, `${fixed()}^2`).split("\n")).toEqual([head, base]);
		expect(git(repo.origin, "show", `${fixed()}:nix/hash`)).toBe("2");
		expect(git(repo.origin, "show", `${fixed()}:other.txt`)).toBe("base");
		expect(github.mutations).toEqual([`enablePullRequestAutoMerge 5 ${fixed()}`]);
		const comment = github.comments[5].at(-1)!.body;
		expect(comment).toContain("`nix` regenerated by the base's [land.generated] command, which ran with no agent");
		expect(comment).toContain(`${fixed()} only regenerates [land.generated] files on ${head} merged with ${base}`);
		expect(github.pulls[0]!.body).toContain("mechanical fix by quest land generate:");
		const first = fixed();
		expect(history(state, 5)!.rounds).toMatchObject([{ outcome: "generated", after: first }]);

		// The base moves again, conflicting in the regenerated file: the watcher regenerates its own regeneration, and
		// the reviewed head's pass still carries through both.
		const newer = repo.advance({ "nix/hash": "newer\n" });
		// GitHub's auto-merge enqueues the armed head as the App that armed it.
		pull.enqueues.push({ createdAt: at(15), actor: APP });
		pull.armed = undefined;
		pull.removals.push({
			id: "R2",
			createdAt: at(20),
			reason: "merge_conflict",
			actor: "github-merge-queue",
			before: first,
		});
		github.now = Date.parse(at(21));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 merge_conflict fix",
			"generating 5",
		]);
		await exited(state);
		github.now = Date.parse(at(25));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${fixed()}`]);
		expect(git(repo.origin, "rev-parse", `${fixed()}^1`, `${fixed()}^2`).split("\n")).toEqual([first, newer]);
		expect(github.comments[5].at(-1)!.body).toContain(
			`${fixed()} only regenerates [land.generated] files on ${first} merged with ${newer}, itself regenerated from ${head}, so the quest review of one of them covers it`,
		);
		expect(history(state, 5)!.rounds.map((round) => round.outcome)).toEqual(["generated", "generated"]);
	});

	test("a failed build's stale [land.generated] files are regenerated, carrying the protected head's review", async () => {
		const { repo, state, fix, context } = setup();
		const built = repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n", ".github/workflows/ci.yml": "new\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
			],
		};
		const github = { ...world([pull], [failedRun(5, at(3), built)]), origin: repo.origin };
		github.reviews = reviewed(repo, head);
		github.now = Date.parse(at(6));
		fix.round(5, generateScript("exit 1"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"generating 5",
		]);
		await exited(state);
		github.now = Date.parse(at(10));
		const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${fixed()}`]);
		// The head already held the base it was built on, so the commit is the regeneration alone.
		expect(git(repo.origin, "rev-list", "--parents", "-n", "1", fixed()).split(" ")).toEqual([fixed(), head]);
		expect(git(repo.origin, "show", `${fixed()}:nix/hash`)).toBe("2");
		expect(github.comments[5].at(-1)!.body).toContain(`so ${head}'s quest review covers it`);
		// Only the generate pass ran: no agent round.
		expect(fix.calls()).toHaveLength(1);
	});

	test("a [land.generated] pass that changes nothing or fails leaves the PR to the fixer, which still may not edit it", async () => {
		for (const failing of [false, true]) {
			const { repo, state, fix, context } = setup();
			const built = repo.advance(GENERATED);
			const head = repo.pull(5, { "feature.txt": "new\n" });
			const pull: Pull = {
				number: 5,
				head,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
				],
			};
			const github = { ...world([pull], [failedRun(5, at(3), built)]), origin: repo.origin };
			github.now = Date.parse(at(6));
			// Unchanged, the hash is current; failing, the pass never commits. Either way the agent's edit of a declared
			// build path is still off limits to it.
			fix.round(
				5,
				failing
					? `[ ! -f .git/quest-land-generate.json ] || { echo 'generator: lock is unreadable'; exit 1; }\n${fixScript("nix/hash")}`
					: generateScript(fixScript("nix/hash")),
			);
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 5 failed_checks fix",
				"generating 5",
			]);
			await exited(state);
			github.now = Date.parse(at(10));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["escalated 5", "fixing 5"]);
			expect(readRemoval(state, 5)!.generated).toMatchObject({
				base: built,
				outcome: { kind: failing ? "failed" : "unchanged" },
			});
			await exited(state);
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(["handback 5"]);
			expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(head);
			const handback = github.comments[5].at(-1)!.body;
			expect(handback).toContain("off-limits fixer edit");
			// How the pass ended reaches the fixer and the handback, not only the daemon's log: a failure with its
			// command's output, and files already current as no failure at all.
			const input = readFileSync(fix.calls()[1]!.split(" ")[1]!, "utf8");
			for (const why of failing
				? ["The base's [land.generated] pass failed", "fixer crashed (exit 1)", "generator: lock is unreadable"]
				: ["The base's [land.generated] files were already current"]) {
				expect(handback).toContain(why);
				expect(input).toContain(why);
			}
			expect(handback.includes("failed first")).toBe(failing);
			expect(fix.calls()).toHaveLength(2);
		}
	});

	test("a failure a [land.generated] pass left recurring still gets the fixer's round", async () => {
		const { repo, state, fix, context } = setup();
		// Nothing is protected here, so no review stands in the way of either head. The generator is not deterministic, so
		// regenerating the watcher's own regeneration would put back a new head that fails the same way, forever.
		const built = repo.advance({
			...GENERATED,
			"quest.toml":
				'[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash; date +%s%N > nix/stamp"]\n',
		});
		const head = repo.pull(5, { lock: "2\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
			],
		};
		const github = { ...world([pull], [failedRun(5, at(3), built)]), origin: repo.origin };
		github.now = Date.parse(at(6));
		// The fixer names the same failure the pass's round recorded.
		fix.round(5, generateScript(fixScript("fixed.txt", "Check / test: just test")));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"generating 5",
		]);
		await exited(state);
		github.now = Date.parse(at(10));
		const current = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${current()}`]);
		const regenerated = current();

		// The regenerated head fails the same way on the same base: no second pass runs, so the fixer takes it, and its
		// fix of that failure is no repeat of the pass, which ran no model.
		pull.queued = undefined;
		pull.removals.push({
			id: "R2",
			createdAt: at(20),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before: regenerated,
		});
		github.runs.push({ ...failedRun(5, at(15), built), id: 8, head_sha: "f".repeat(40) });
		github.now = Date.parse(at(21));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"fixing 5",
		]);
		await exited(state);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${current()}`]);
		expect(git(repo.origin, "rev-parse", `${current()}^`)).toBe(regenerated);
		expect(history(state, 5)!.rounds.map((round) => [round.outcome, round.failure])).toEqual([
			["generated", "Check / test: just test"],
			["fixed", "Check / test: just test"],
		]);
	});

	test("host trouble that interrupts a [land.generated] pass runs it again rather than spending it", async () => {
		const { repo, state, fix, context } = setup();
		const built = repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: head },
			],
		};
		const github = { ...world([pull], [failedRun(5, at(3), built)]), origin: repo.origin };
		github.now = Date.parse(at(6));
		// The wrapper fails on its own first, then a daemon restart stops the pass, then it runs. Telling a restart from a
		// crash reads process identities from /proc, which only Linux has.
		const linux = process.platform === "linux";
		fix.round(
			5,
			`n=$(cat '${fix.tools}/count' 2>/dev/null || echo 0)
echo $((n + 1)) > '${fix.tools}/count'
[ "$n" != 0 ] || { echo 'container runtime: no space left on device' >&3; exit 1; }
${linux ? '[ "$n" != 1 ] || exit 1\n' : ""}quest land fix "$1" "$2"
`,
		);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"generating 5",
		]);
		await exited(state);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"interrupted 5",
			"generating 5",
		]);
		expect(readRemoval(state, 5)!.generated).toMatchObject({
			base: built,
			outcome: { kind: "interrupted", times: 1 },
		});
		await exited(state);
		if (linux) {
			const job = join(
				state,
				readdirSync(state).find((name) => /^watch-job-.*\.json$/.test(name))!,
			);
			writeFileSync(job, JSON.stringify({ ...JSON.parse(readFileSync(job, "utf8")), daemon: "another-boot:1" }));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"interrupted 5",
				"generating 5",
			]);
			expect(readRemoval(state, 5)!.generated).toMatchObject({ outcome: { kind: "interrupted", times: 2 } });
			await exited(state);
		}
		github.now = Date.parse(at(10));
		const fixed = git(repo.origin, "rev-parse", "refs/heads/branch-5");
		const lines = await watchPass(REPOSITORY, { state }, deps(github), context);
		const regenerated = git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(regenerated).not.toBe(fixed);
		expect(lines).toEqual([`requeued 5 ${regenerated}`]);
		expect(git(repo.origin, "show", `${regenerated}:nix/hash`)).toBe("2");
		// No agent round ran.
		expect(fix.calls()).toHaveLength(linux ? 3 : 2);
	});

	test("a quest-file conflict is merged with the quest driver, and a code conflict goes to the fixer", async () => {
		const { repo, state, fix, context } = setup(1);
		const quests = repo.pull(3, {
			"quest/m0/launch.md": LAUNCH(["a", "c"]),
			"quest/m0/c.md": "# [S] C\n\n## Goal\n\nC.\n",
		});
		const code = repo.pull(4, { "code.txt": "one\nII\nthree\n" });
		const failing = repo.pull(6, { "feature.txt": "new\n" });
		const built = repo.main();
		const base = repo.advance({
			"quest/m0/launch.md": LAUNCH(["a", "b"]),
			"quest/m0/b.md": "# [S] B\n\n## Goal\n\nB.\n",
			"code.txt": "one\n2\nthree\n",
		});
		const conflict = (number: number, head: string, minute: number): Pull => ({
			number,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{
					id: `R${number}`,
					createdAt: at(minute),
					reason: "merge_conflict",
					actor: "github-merge-queue",
					before: head,
				},
			],
			// Its checks run again on the merge: auto-merge waits for them.
			mergeState: "BLOCKED",
		});
		const github = {
			...world(
				[
					conflict(3, quests, 4),
					conflict(4, code, 5),
					{
						number: 6,
						head: failing,
						enqueues: [{ createdAt: at(1), actor: "maintainer" }],
						removals: [
							{
								id: "R6",
								createdAt: at(6),
								reason: "failed_checks",
								actor: "github-merge-queue",
								before: failing,
							},
						],
					},
				],
				[failedRun(6, at(3), built)],
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(7));
		fix.round(
			4,
			`git checkout -q "pr-$2"
git merge -q base || true
printf 'one\\nII and 2\\nthree\\n' > code.txt
git add code.txt
git commit -qm 'preserve both sides'
printf '[{"number":%s,"action":"fixed","head":"%s","reason":"preserve both conflict sides"}]' "$2" "$(git rev-parse HEAD)" > quest-land-result.json
`,
		);
		fix.round(6, flakyScript);
		const merged = () => git(repo.origin, "rev-parse", "refs/heads/branch-3");
		const pull3Body = () => github.pulls.find((pull) => pull.number === 3)!.body;
		// One fixer slot: the quest-file conflict needs none, the code conflict takes it, and the failed build waits.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 3 merge_conflict fix",
			"removed 4 merge_conflict fix",
			"removed 6 failed_checks fix",
			`merged 3 ${merged()}`,
			"fixing 4",
			`requeued 3 ${merged()}`,
		]);
		expect(git(repo.origin, "show", `${merged()}:quest/m0/launch.md`)).toBe(LAUNCH(["a", "b", "c"]).trim());
		expect(git(repo.origin, "rev-parse", `${merged()}^1`, `${merged()}^2`).split("\n")).toEqual([quests, base]);
		expect(github.mutations).toEqual([`enablePullRequestAutoMerge 3 ${merged()}`]);
		expect(github.comments[3].at(-1)!.body).toContain(
			`armed auto-merge on this pull request at ${merged()}, so it joins the back of the merge queue once its required checks pass, with main at ${base} merged in by the quest merge driver`,
		);
		expect(pull3Body()).toContain(
			`mechanical fix by quest land watch: \`merged main at ${base} with the quest merge driver\``,
		);
		expect(history(state, 3)!.rounds).toMatchObject([
			{ outcome: "merged", failure: `merge conflict with ${base}` },
		]);
		await exited(state);
		// The code conflict's fixer got the current base and the merge's conflict, never the build's base.
		const [call] = fix.calls();
		expect(call).toMatch(/^high .*\/fixer-input-4-\w+\.log 4$/);
		const input = readFileSync(call.split(" ")[1], "utf8");
		expect(input).toContain(`conflicts with main at ${base}`);
		expect(input).toContain("CONFLICT (content): Merge conflict in code.txt");
		expect(input).toContain("== The pull request's own checks on ");
		expect(input).toContain("It reported no checks.");

		github.now = Date.parse(at(8));
		const resolved = () => git(repo.origin, "rev-parse", "refs/heads/branch-4");
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			`requeued 4 ${resolved()}`,
			"fixing 6",
		]);
		expect(git(repo.origin, "show", `${resolved()}:code.txt`)).toBe("one\nII and 2\nthree");
		await exited(state);
		// A failed build's fixer reads that build's log first.
		const [, input6] = fix.calls()[1].split(" ");
		expect(
			readFileSync(input6, "utf8").startsWith(readFileSync(readRemoval(state, 6)!.log, "utf8").trimEnd()),
		).toBe(true);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 6 ${failing}`]);
		expect(github.mutations.slice(1)).toEqual([
			`enablePullRequestAutoMerge 4 ${resolved()}`,
			`enqueuePullRequest 6 ${failing}`,
		]);
		const [note, requeued] = github.comments[6].slice(-2).map((comment) => comment.body);
		expect(note).toContain("land fixer note:\n\n> render_timeout timed out under load.");
		expect(requeued).toContain(
			"unchanged, since the land fixer judged the failure flaky: `just test: render_timeout`",
		);

		// The merge's checks passed, but GitHub left the armed pick out of the queue: the watcher enqueues it.
		github.pulls.find((pull) => pull.number === 3)!.mergeState = "CLEAN";
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`enqueued 3 ${merged()}`]);
		expect(github.mutations.at(-1)).toBe(`enqueuePullRequest 3 ${merged()}`);
	});

	// GitHub's queue merges a PR cleanly onto a base that finished a quest it links, so only `quest check` fails.
	for (const dangling of ["finished", "mistyped", "both"] as const) {
		test(`a failed build's dangling link to a ${dangling} quest ${dangling === "finished" ? "is dropped by merging its base, with no fixer" : "goes to the fixer"}`, async () => {
			const { repo, state, fix, context } = setup();
			const target = dangling === "mistyped" ? "nope" : "a";
			const head = repo.pull(5, {
				"quest/m0/b.md": `# [S] B\n\n## Goal\n\nB, after [A](/quest/m0/${target}.md)${dangling === "both" ? " and [N](/quest/m0/nope.md)" : ""}.\n`,
			});
			const built = repo.advance({
				"quest/m0/a.md": null,
				"quest/m0/launch.md": "# [S] Launch\n\n## Goal\n\nLaunch.\n",
			});
			const run = failedRun(5, at(3), built);
			run.jobs[3].log = `2026-11-01T12:03:00.1234567Z quest check\n2026-11-01T12:04:00.1234567Z quest/m0/b.md:5: link does not resolve: /quest/m0/${target}.md\n`;
			const github = {
				...world(
					[
						{
							number: 5,
							head,
							enqueues: [{ createdAt: at(1), actor: "maintainer" }],
							removals: [
								{
									id: "R5",
									createdAt: at(5),
									reason: "failed_checks",
									actor: "github-merge-queue",
									before: head,
								},
							],
						},
					],
					[run],
				),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));
			fix.round(5, flakyScript);
			const merged = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			if (dangling !== "finished") {
				// The base's merge leaves a link dangling, so the fixer gets the build, and the merge waits for the base to move.
				expect(out).toEqual(["removed 5 failed_checks fix", "fixing 5"]);
				expect(readRemoval(state, 5)!.unmerged).toBe(built);
				await exited(state);
				return;
			}
			expect(out).toEqual(["removed 5 failed_checks fix", `merged 5 ${merged()}`, `requeued 5 ${merged()}`]);
			expect(fix.calls()).toEqual([]);
			expect(git(repo.origin, "show", `${merged()}:quest/m0/b.md`)).toBe("# [S] B\n\n## Goal\n\nB, after A.");
			expect(git(repo.origin, "rev-parse", `${merged()}^1`, `${merged()}^2`).split("\n")).toEqual([head, built]);
			expect(github.comments[5].at(-1)!.body).toContain(
				`with main at ${built} merged in by the quest merge driver`,
			);
			expect(history(state, 5)!.rounds).toMatchObject([{ outcome: "merged" }]);
		});
	}

	test("a Dependabot pick by the App is fixed like any other, until it is flaky three times in a row", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const head = repo.pull(7, { "Cargo.lock": "bumped\n" });
		// Its workflow enqueues it with the App's token.
		const pull: Pull = { number: 7, head, enqueues: [{ createdAt: at(1), actor: APP }], removals: [] };
		const github = { ...world([pull], []), origin: repo.origin };
		fix.round(7, flakyScript);
		for (let round = 1; round <= REQUEUE_LIMIT; round++) {
			const minute = round * 10;
			pull.queued = undefined;
			pull.removals.push({
				id: `R${round}`,
				createdAt: at(minute),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: head,
			});
			github.runs.push({ ...failedRun(7, at(minute - 2), base), id: round });
			github.now = Date.parse(at(minute + 1));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 7 failed_checks fix",
				"fixing 7",
			]);
			expect(readRemoval(state, 7)!.pick).toEqual({ by: `${APP}[bot]`, at: at(1) });
			await exited(state);
			github.now = Date.parse(at(minute + 2));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				round < REQUEUE_LIMIT ? `requeued 7 ${head}` : "handback 7",
			]);
		}
		expect(github.mutations).toEqual([`enqueuePullRequest 7 ${head}`, `enqueuePullRequest 7 ${head}`]);
		expect(github.comments[7].at(-1)!.body).toContain("stop rule (requeue limit)");
		expect(history(state, 7)!.rounds.map((round) => round.outcome)).toEqual(["flaky", "flaky", "handback"]);

		// The handback ended the pick: the workflow's next enqueue, even of the same head, is a new one.
		pull.enqueues.push({ createdAt: at(50), actor: APP });
		pull.removals.push({
			id: "R9",
			createdAt: at(55),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before: head,
		});
		github.now = Date.parse(at(56));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 7 failed_checks fix",
			"fixing 7",
		]);
		expect(readRemoval(state, 7)!.pick).toEqual({ by: `${APP}[bot]`, at: at(50) });
		expect(history(state, 7)).toEqual({ pick: at(50), rounds: [] });
		await exited(state);
	});

	test("a contributor's head is handed back unrepaired, unless a writer picked a takeover; a bot's is repaired", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const decision = "https://github.com/upstream/project/pull/6#issuecomment-1";
		const post = (login: string, association: string, body: string, url: string, createdAt: string) => ({
			author: { __typename: "User", login },
			authorAssociation: association,
			body,
			url,
			createdAt,
		});
		const comments = (...nodes: ReturnType<typeof post>[]) => ({
			comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
		});
		const removed = (number: number, author: NonNullable<Pull["author"]>, activity?: Pull["activity"]): Pull => {
			const head = repo.pull(number, { [`feature-${number}.txt`]: "new\n" });
			return {
				number,
				head,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{
						id: `R${number}`,
						createdAt: at(5),
						reason: "failed_checks",
						actor: "github-merge-queue",
						before: head,
					},
				],
				author,
				activity,
			};
		};
		const stranger = { login: "stranger", association: "NONE" };
		const pulls = [
			// A writer's refusal opens with the same words, which no takeover is.
			removed(
				5,
				stranger,
				comments(
					post("maintainer", "OWNER", "Maintainer decision: no takeover", decision, at(2)),
					post("maintainer", "OWNER", "Maintainer decision: takeover declined", `${decision}-3`, at(2)),
					post("maintainer", "OWNER", "Maintainer decision: takeover?", `${decision}-4`, at(2)),
					post("maintainer", "OWNER", "Maintainer decision: ❌ takeover", `${decision}-5`, at(2)),
				),
			),
			// A writer's takeover pick, which a writer's later comment settled, and one a stranger wrote for themself.
			removed(
				6,
				stranger,
				comments(
					post("maintainer", "OWNER", "Maintainer decision: takeover", decision, at(2)),
					post("maintainer", "OWNER", `Settled in ${decision}.`, `${decision}-2`, at(3)),
				),
			),
			removed(7, stranger, comments(post("stranger", "NONE", "Maintainer decision: takeover", decision, at(2)))),
			// A takeover of a head no security pass cleared, as one whose commits a fork forged as a writer's.
			removed(
				10,
				stranger,
				comments(post("maintainer", "OWNER", "Maintainer decision: takeover", `${decision}-10`, at(2))),
			),
		];
		const github = {
			...world(
				pulls,
				pulls.map((pull) => ({ ...failedRun(pull.number, at(3), base), id: pull.number })),
			),
			origin: repo.origin,
		};
		// A writer's review of 6 left a code finding open but its security pass clear, on its head and empty body.
		const taken = pulls[1]!.head;
		github.reviews = {
			[taken]: [
				{
					state: "FAILURE",
					description: `Risk low, risk file none, body ${await bodyDigest("")}, security clear: findings open`,
					targetUrl: reviewTarget(
						{ owner: "upstream", repo: "project" },
						git(repo.origin, "merge-base", "refs/heads/main", taken),
						taken,
					),
					createdAt: at(4),
					creator: { __typename: "User", login: "maintainer" },
				},
			],
		};
		github.now = Date.parse(at(6));
		for (const pull of pulls) fix.round(pull.number, fixScript("fixed.txt"));
		// No fixer runs on 5, 7, or 10, whose heads it would run checks of.
		const output = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(output.filter((line) => line.startsWith("fixing") || line.startsWith("refused"))).toEqual([
			"refused 5 contributor",
			"fixing 6",
			"refused 7 contributor",
			"refused 10 contributor",
		]);
		await exited(state);
		github.now = Date.parse(at(7));
		output.push(...(await watchPass(REPOSITORY, { state }, deps(github), context)));
		// The repair of 6 is a new head no pass has read, so it goes back for one rather than into the queue.
		expect(output.filter((line) => line.startsWith("handback")).sort()).toEqual([
			"handback 10",
			"handback 5",
			"handback 6",
			"handback 7",
		]);
		const tip = (number: number) => git(repo.origin, "rev-parse", `refs/heads/branch-${number}`);
		for (const number of [5, 7, 10]) {
			expect(tip(number)).toBe(pulls.find((pull) => pull.number === number)!.head);
			expect(github.comments[number]!.at(-1)!.body).toContain("stranger cannot push to upstream/project");
		}
		expect(github.comments[10]!.at(-1)!.body).toContain(
			`a maintainer took it over, but its head stranger cannot push to upstream/project, and the security pass on ${pulls[3]!.head} is missing`,
		);
		expect(tip(6)).not.toBe(taken);
		expect(github.comments[6]!.at(-1)!.body).toContain(`the security pass on ${tip(6)} is missing`);
		expect(github.comments[6]!.at(-1)!.body).toContain("Recommendation: run /quest-review on its head");

		// A bot's PR is its installer's, so its repair is pushed, as for Dependabot's.
		const bot = removed(8, { login: "renovate[bot]", association: "NONE", bot: true });
		github.pulls.push(bot);
		github.runs.push({ ...failedRun(8, at(8), base), id: 8 });
		fix.round(8, fixScript("fixed.txt"));
		github.now = Date.parse(at(10));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		await exited(state);
		github.now = Date.parse(at(11));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(tip(8)).not.toBe(bot.head);

		// A bot's head in a fork is no installer's, so it is refused like a stranger's, which only its own repository's is not.
		const forked: ReturnType<typeof removed> = {
			...removed(9, { login: "renovate[bot]", association: "NONE", bot: true }),
			fork: "stranger/project",
		};
		github.pulls.push(forked);
		const api = new GitHub(deps(github));
		await expect(refuseContributor(api, "upstream/project", forked, "main")).rejects.toThrow(
			"renovate[bot] cannot push to upstream/project",
		);
		delete forked.fork;
		await refuseContributor(api, "upstream/project", forked, "main");
	});

	test("a failure on the base or from the runner is requeued with no flaky verdict, and one with no cause goes back", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const heads = [5, 6].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const github = { ...world([], []), origin: repo.origin };
		const drop = async (number: number, minute: number, script: string) => {
			fix.round(number, script);
			const pull = github.pulls.find((item) => item.number === number);
			const removal = {
				id: `R${minute}`,
				createdAt: at(minute),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: heads[number - 5],
			};
			if (pull) {
				pull.queued = undefined;
				pull.removals.push(removal);
			} else
				github.pulls.push({
					number,
					head: heads[number - 5],
					enqueues: [{ createdAt: at(minute - 5), actor: "maintainer" }],
					removals: [removal],
				});
			github.runs.push({ ...failedRun(number, at(minute - 2), base), id: minute });
			github.now = Date.parse(at(minute + 1));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				`removed ${number} failed_checks fix`,
				`fixing ${number}`,
			]);
			await exited(state);
			github.now = Date.parse(at(minute + 2));
			return watchPass(REPOSITORY, { state }, deps(github), context);
		};
		// When the base already advanced before a `cause: "base"` fixer finished, it requeues immediately
		// with no flaky verdict and zero requeue-limit cost.
		const dropMovedBase = async (number: number, minute: number, script: string) => {
			fix.round(number, script);
			const currentBase = repo.main();
			const pull = github.pulls.find((item) => item.number === number);
			const removal = {
				id: `R${minute}`,
				createdAt: at(minute),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: heads[number - 5],
			};
			if (pull) {
				pull.queued = undefined;
				pull.removals.push(removal);
			} else
				github.pulls.push({
					number,
					head: heads[number - 5],
					enqueues: [{ createdAt: at(minute - 5), actor: "maintainer" }],
					removals: [removal],
				});
			github.runs.push({ ...failedRun(number, at(minute - 2), currentBase), id: minute });
			github.now = Date.parse(at(minute + 1));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				`removed ${number} failed_checks fix`,
				`fixing ${number}`,
			]);
			await exited(state);
			repo.advance({ [`base-${minute}.txt`]: "moved\n" });
			github.now = Date.parse(at(minute + 2));
			return watchPass(REPOSITORY, { state }, deps(github), context);
		};
		expect(await dropMovedBase(5, 10, requeueScript("base"))).toEqual([`requeued 5 ${heads[0]}`]);
		expect(github.comments[5].at(-1)!.body).toContain(
			"unchanged, since the land fixer found the failure on the base too: `just test: render_timeout`",
		);
		expect(await dropMovedBase(5, 20, requeueScript("base"))).toEqual([`requeued 5 ${heads[0]}`]);
		// The runner's round spends none of the flaky budget, but gets only one retry.
		expect(await drop(5, 30, requeueScript("environment"))).toEqual([`requeued 5 ${heads[0]}`]);
		expect(await drop(5, 35, requeueScript("environment"))).toEqual(["handback 5"]);
		const backoff = github.comments[5].at(-1)!.body;
		expect(backoff).toContain("stop rule (runner environment)");
		expect(backoff).toContain("Recommendation: check the runner's health");
		expect(backoff).not.toContain("/quest-iterate");
		expect(history(state, 5)!.rounds.map((round) => round.outcome)).toEqual([
			"base",
			"base",
			"environment",
			"handback",
		]);
		expect(readFlaky(state)).toEqual([]);
		// So the test's first genuine flake is its first verdict.
		expect(await drop(6, 40, requeueScript("flaky"))).toEqual([`requeued 6 ${heads[1]}`]);
		expect(readFlaky(state)).toMatchObject([{ failure: "just test: render_timeout", verdicts: [{ number: 6 }] }]);
		// A requeue that names no cause outside the PR is no progress, and goes back.
		expect(await drop(6, 50, requeueScript())).toEqual(["handback 6"]);
		expect(github.comments[6].at(-1)!.body).toContain("stop rule (no new commit)");
		expect(readFlaky(state)[0].verdicts).toHaveLength(1);
	});

	test("a runner that fails before a PR's code runs requeues it unfixed once, and pauses the watcher when it fails another PR", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const heads = [5, 6, 7].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const github = { ...world([], []), origin: repo.origin };
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		const drop = (number: number, minute: number, runner: string) => {
			const pull = github.pulls.find((item) => item.number === number);
			const removal = {
				id: `R${minute}`,
				createdAt: at(minute),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: heads[number - 5],
			};
			if (pull) {
				pull.queued = undefined;
				pull.removals.push(removal);
			} else
				github.pulls.push({
					number,
					head: heads[number - 5],
					enqueues: [{ createdAt: at(minute - 5), actor: "maintainer" }],
					removals: [removal],
				});
			const run = failedRun(number, at(minute - 2), base);
			run.jobs[3].log = brokenRunner(runner);
			github.runs.push({
				...run,
				id: minute,
				jobs: run.jobs.map((job) => ({ ...job, id: job.id + minute * 10 })),
			});
			github.now = Date.parse(at(minute + 1));
		};
		drop(5, 10, "ci-1");
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "runner 5", `requeued 5 ${heads[0]}`]);
		expect(github.comments[5].at(-1)!.body).toContain(
			"unchanged, since its runner failed before any of its code ran: `Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum`",
		);
		// One retry, then the pick backs off without asking for /quest-iterate, and no fixer ever ran.
		drop(5, 20, "ci-2");
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "runner 5", "handback 5"]);
		const backoff = github.comments[5].at(-1)!.body;
		expect(backoff).toContain("stop rule (runner environment)");
		expect(backoff).toContain("Recommendation: check the runner's health");
		expect(backoff).not.toContain("/quest-iterate");
		expect(fix.calls()).toEqual([]);
		expect(readFlaky(state)).toEqual([]);
		expect(warnings).toEqual([]);
		// A fixer round on another PR is still running when another PR on the same runner fails within the window.
		const gate = join(tempDir(), "go");
		drop(7, 25, "elsewhere");
		github.runs.at(-1)!.jobs[3].log = "running tests\nFAIL queue.test.ts\n";
		fix.round(7, `while [ ! -e '${gate}' ]; do sleep 0.01; done\n${flakyScript}`);
		expect(await watch()).toEqual(["removed 7 failed_checks fix", "fixing 7"]);
		// That pauses the watcher: it takes no dropped PR until the pause ends.
		drop(6, 30, "ci-2");
		expect(await watch()).toEqual(["removed 6 failed_checks fix", `paused ci-2 ${new Date(at(61)).toISOString()}`]);
		expect(warnings).toEqual([
			`quest land watch: runner ci-2 failed the builds of 5 and 6 before their code ran (Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum); paused taking dropped pull requests until ${new Date(at(61)).toISOString()}`,
		]);
		// The round that finishes during the pause is held rather than re-queued onto the failing runner.
		writeFileSync(gate, "");
		await exited(state);
		expect(await watch()).toEqual([]);
		expect(github.pulls.find((item) => item.number === 7)!.queued).toBeUndefined();
		github.now = Date.parse(at(62));
		expect(await watch()).toEqual([`requeued 7 ${heads[2]}`, "runner 6", `requeued 6 ${heads[1]}`]);
		expect(warnings).toHaveLength(1);
	});

	test("off the merge branch a flaky test is never recorded or disabled, and the requeue limit hands the PR back", async () => {
		const { repo, state, fix, context } = setup();
		// quest.toml names another merge branch, so main's queue stands in for stable's.
		const base = repo.advance({ "quest.toml": '[repo]\nmerge = "trunk"\n' });
		const head = repo.pull(7, { "feature.txt": "new\n" });
		const pull: Pull = { number: 7, head, enqueues: [{ createdAt: at(1), actor: "maintainer" }], removals: [] };
		const github = { ...world([pull], []), origin: repo.origin };
		// A test the merge branch's queue saw flake, in the state both queues share, is known there only.
		const known = { failure: "just test: render_timeout", quest: "quest/m0/flaky/render-timeout.md" };
		saveFlaky(state, [{ ...known, verdicts: [{ job: "watch-job-a.json", number: 5, at: at(0), jobs: [] }] }]);
		// So each round here is told of no known flaky test, and may disable nothing.
		fix.round(7, `[ ! -e .git/quest-land-flaky.json ]\n${flakyScript}`);
		for (let round = 1; round <= REQUEUE_LIMIT; round++) {
			const minute = round * 10;
			pull.queued = undefined;
			pull.removals.push({
				id: `R${round}`,
				createdAt: at(minute),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: head,
			});
			github.runs.push({ ...failedRun(7, at(minute - 2), base), id: round });
			github.now = Date.parse(at(minute + 1));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 7 failed_checks fix",
				"fixing 7",
			]);
			await exited(state);
			github.now = Date.parse(at(minute + 2));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				round < REQUEUE_LIMIT ? `requeued 7 ${head}` : "handback 7",
			]);
		}
		// Its verdicts here are not recorded, so none counts toward a disable on the merge branch.
		expect(readFlaky(state)).toMatchObject([{ ...known, verdicts: [{ number: 5 }] }]);
		expect(github.mutations).toEqual([`enqueuePullRequest 7 ${head}`, `enqueuePullRequest 7 ${head}`]);
		const comment = github.comments[7].at(-1)!.body;
		expect(comment).toContain("stop rule (requeue limit)");
		expect(comment).toContain(
			"revert its cause on trunk, then port the change to main, whose queue never disables a test.",
		);
	});

	test("a test seen flaking twice is disabled in its own pull request, which the watcher enqueues", async () => {
		const { repo, state, fix, context } = setup();
		const base = repo.main();
		const heads = [5, 6, 7, 8].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const github = { ...world([], []), origin: repo.origin };
		/** The first flaky requeue, naming render_timeout with the command that ran it. */
		const first = `[ ! -e .git/quest-land-flaky.json ]
printf '[{"number":%s,"action":"requeue","reason":"healthy; flaky test","cause":"flaky","failure":"cargo nextest run --locked --tests: render_timeout"}]' "$2" > quest-land-result.json
`;
		/** A requeue naming render_timeout by its known quest, disabling it at the checkout's HEAD after `script`. */
		const flaky = (script: string) => `${script}
printf '[{"number":%s,"action":"requeue","reason":"healthy; flaky test","cause":"flaky","failure":"%s","quest":"quest/m0/flaky/render-timeout.md","disable":"%s"}]' "$2" "$FAILURE" "$(git rev-parse HEAD)" > quest-land-result.json
`;
		/** A disabling commit on base that skips the test, naming the quest it was told, and writes `extra`. */
		const disabling = (
			extra: string,
		) => `grep -q '"quest":"quest/m0/flaky/render-timeout.md"' .git/quest-land-flaky.json
git checkout -q -b disable base
printf 'skip render_timeout: /quest/m0/flaky/render-timeout.md\\n' > skip.txt
${extra}
git add -A
git commit -qm 'disable render_timeout'`;
		// The first verdict cannot disable: the test is not yet known. The second's disable edits a protected
		// path and is refused, the third's edits quest/, and the fourth's is opened as its own pull request.
		// Each later one names the test differently, as fixers did on moq-dev/moq, and its quest keeps it one test.
		fix.round(5, first);
		fix.round(6, flaky(`${disabling("printf 'changed\\n' > flake.nix")}\nFAILURE='moq-relay render_timeout'`));
		fix.round(
			7,
			flaky(
				`${disabling("mkdir -p quest/m0/flaky\nprintf '# x\\n' > quest/m0/flaky/render-timeout.md")}\nFAILURE='render_timeout'`,
			),
		);
		fix.round(8, flaky(`${disabling("")}\nFAILURE='cargo nextest run --locked --tests: render_timeout'`));
		const said: string[][] = [];
		for (const [index, number] of [5, 6, 7, 8].entries()) {
			const minute = (index + 1) * 10;
			github.pulls.push({
				number,
				head: heads[index],
				enqueues: [{ createdAt: at(minute - 5), actor: "maintainer" }],
				removals: [
					{
						id: `R${number}`,
						createdAt: at(minute),
						reason: "failed_checks",
						actor: "github-merge-queue",
						before: heads[index],
					},
				],
			});
			github.runs.push({ ...failedRun(number, at(minute - 2), base), id: number * 10 });
			github.now = Date.parse(at(minute + 1));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				`removed ${number} failed_checks fix`,
				`fixing ${number}`,
			]);
			await exited(state);
			github.now = Date.parse(at(minute + 2));
			said.push(await watchPass(REPOSITORY, { state }, deps(github), context));
		}
		const branch = github.pulls.find((pull) => pull.number === 9)?.branch;
		expect(branch).toMatch(/^quest-land\/flaky-[0-9a-f]{12}$/);
		const head = git(repo.origin, "rev-parse", `refs/heads/${branch}`);
		expect(said).toEqual([
			[`requeued 5 ${heads[0]}`],
			[expect.stringMatching(/^disable refused 6: Error: off-limits fixer edit/), `requeued 6 ${heads[1]}`],
			[
				"disable refused 7: Error: a disable must leave quest/ as the base has it; quest land watch adds its quest",
				`requeued 7 ${heads[2]}`,
			],
			[`disable 8 ${head}`, `requeued 8 ${heads[3]}`, "disabled render-timeout 9"],
		]);
		// The disable is the fixer's skip on the base and the watcher's quest from its template on top, with
		// the epic it creates, enqueued like any other pull request with no pick.
		expect(git(repo.origin, "rev-parse", `${head}^^`)).toBe(base);
		expect(git(repo.origin, "diff", "--name-only", base, `${head}^`)).toBe("skip.txt");
		expect(git(repo.origin, "diff", "--name-only", `${head}^`, head).split("\n")).toEqual([
			"quest/m0/flaky/README.md",
			"quest/m0/flaky/render-timeout.md",
		]);
		const quest = git(repo.origin, "show", `${head}:quest/m0/flaky/render-timeout.md`);
		expect(quest).toContain("# [S] Fix the flaky test render-timeout");
		expect(quest).toContain("- [Job 1](https://github.com/upstream/project/actions/runs/50/job/71)");
		expect(git(repo.origin, "show", `${head}:quest/m0/flaky/README.md`)).toContain("## Goal");
		expect(github.mutations).toEqual([
			`enqueuePullRequest 5 ${heads[0]}`,
			`enqueuePullRequest 6 ${heads[1]}`,
			`enqueuePullRequest 7 ${heads[2]}`,
			`enqueuePullRequest 8 ${heads[3]}`,
			`enqueuePullRequest 9 ${head}`,
		]);
		const opened = github.pulls.find((pull) => pull.number === 9)!;
		expect(opened.title).toBe("quest land: disable the flaky test render-timeout");
		expect(opened.body).toContain(
			"The land fixer judged `cargo nextest run --locked --tests: render_timeout` flaky 4 times, most recently in",
		);
		expect(opened.body).toContain(
			"#6 ([job 1](https://github.com/upstream/project/actions/runs/60/job/71)), #7 ([job 1](https://github.com/upstream/project/actions/runs/70/job/71))",
		);
		expect(opened.body).toContain("adds its follow-up quest, `quest/m0/flaky/render-timeout.md`");
		expect(opened.body).toContain(`## Review\n\nmechanical fix by Claude: \``);
		expect(opened.body).toContain(`(head ${head})`);
		expect(readFlaky(state)).toMatchObject([
			{
				failure: "cargo nextest run --locked --tests: render_timeout",
				quest: "quest/m0/flaky/render-timeout.md",
				verdicts: [{ number: 5 }, { number: 6 }, { number: 7 }, { number: 8 }],
				disable: {
					head,
					quest: "quest/m0/flaky/render-timeout.md",
					number: 9,
					done: "queued",
				},
			},
		]);

		// A restart neither opens nor enqueues it again, and the disabled test is no longer offered as known.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.mutations).toHaveLength(5);

		// Landed, with its follow-up quest still on the base, it stays disabled.
		git(repo.origin, "update-ref", "refs/heads/main", head);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readFlaky(state)[0].disable).toMatchObject({ number: 9 });
		// A fix removes the skip and deletes the follow-up quest, ending the cycle: the record goes, and the test's next flakes disable it anew.
		const index = join(tempDir(), "index");
		const env = { ...process.env, GIT_INDEX_FILE: index };
		execFileSync("git", ["-C", repo.origin, "read-tree", head], { env });
		execFileSync(
			"git",
			["-C", repo.origin, "rm", "--cached", "-q", "skip.txt", "quest/m0/flaky/render-timeout.md"],
			{ env },
		);
		const tree = execFileSync("git", ["-C", repo.origin, "write-tree"], { env, encoding: "utf8" }).trim();
		const fixed = git(repo.origin, "commit-tree", tree, "-p", head, "-m", "fix render_timeout");
		git(repo.origin, "update-ref", "refs/heads/main", fixed);
		// Not while its pull request still reads as open, as one built on an older base may be.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		github.pulls.find((pull) => pull.number === 9)!.state = "MERGED";
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"reset render-timeout: quest/m0/flaky/render-timeout.md left main",
		]);
		expect(readFlaky(state)).toEqual([]);
		const again = [10, 11].map((number) => repo.pull(number, { [`again-${number}.txt`]: "new\n" }));
		fix.round(10, first);
		fix.round(11, flaky(`${disabling("")}\nFAILURE='render_timeout'`));
		const later: string[][] = [];
		for (const [index, number] of [10, 11].entries()) {
			const minute = (index + 6) * 10;
			github.pulls.push({
				number,
				head: again[index],
				enqueues: [{ createdAt: at(minute - 5), actor: "maintainer" }],
				removals: [
					{
						id: `R${number}`,
						createdAt: at(minute),
						reason: "failed_checks",
						actor: "github-merge-queue",
						before: again[index],
					},
				],
			});
			github.runs.push({ ...failedRun(number, at(minute - 2), fixed), id: number * 10 });
			github.now = Date.parse(at(minute + 1));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				`removed ${number} failed_checks fix`,
				`fixing ${number}`,
			]);
			await exited(state);
			github.now = Date.parse(at(minute + 2));
			later.push(await watchPass(REPOSITORY, { state }, deps(github), context));
		}
		const redisabled = github.pulls.find((pull) => pull.number === 12)!;
		expect(later).toEqual([
			[`requeued 10 ${again[0]}`],
			[
				expect.stringMatching(/^disable 11 [0-9a-f]{40}$/),
				`requeued 11 ${again[1]}`,
				"disabled render-timeout 12",
			],
		]);
		expect(redisabled.title).toBe("quest land: disable the flaky test render-timeout");
		expect(readFlaky(state)).toMatchObject([
			{ verdicts: [{ number: 10 }, { number: 11 }], disable: { number: 12, done: "queued" } },
		]);
	});

	test("a disable whose pull request closes unmerged is forgotten, and one still open is kept", async () => {
		const { repo, state, context } = setup();
		const base = repo.main();
		const disable = repo.pull(9, { "skip.txt": "skip\n" });
		const pull: Pull = { number: 9, head: disable, enqueues: [], removals: [] };
		const github = { ...world([pull], []), origin: repo.origin };
		const record = (ref: string): FlakyTest => ({
			failure: "just test: render_timeout",
			quest: "quest/m0/flaky/render-timeout.md",
			verdicts: [{ job: "watch-job-a.json", number: 5, at: at(1), jobs: [] }],
			disable: {
				head: disable,
				base: { ref, sha: base },
				quest: "quest/m0/flaky/render-timeout.md",
				attribution: "Claude",
				number: 9,
				id: "PR_9",
				done: "queued",
			},
		});
		// Another base's disable is left to the watcher of that base.
		saveFlaky(state, [record("main"), record("stable")]);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readFlaky(state)).toHaveLength(2);
		pull.state = "CLOSED";
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"reset render-timeout: 9 closed unmerged",
		]);
		expect(readFlaky(state)).toMatchObject([{ disable: { base: { ref: "stable" } } }]);
	});

	test("a pick that ends while the fixer runs is left alone, and every handback ends the pick", async () => {
		const { repo, state, fix, context } = setup(5);
		const base = repo.main();
		const moved = repo.pull(8, { "feature.txt": "new\n" });
		const stuck = repo.pull(9, { "other.txt": "new\n" });
		const again = repo.pull(10, { "again.txt": "new\n" });
		const crashed = repo.pull(11, { "crash.txt": "new\n" });
		const retargeted = repo.pull(13, { "retarget.txt": "new\n" });
		const waiting = repo.pull(14, { "waiting.txt": "new\n" });
		const removed = (number: number, head: string): Pull => ({
			number,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{
					id: `R${number}`,
					createdAt: at(5),
					reason: "failed_checks",
					actor: "github-merge-queue",
					before: head,
				},
			],
		});
		const pulls = [
			removed(8, moved),
			removed(9, stuck),
			removed(10, again),
			removed(11, crashed),
			removed(13, retargeted),
			// Retargeted before its fixer could start.
			{ ...removed(14, waiting), base: "release" },
		];
		const github = {
			...world(
				pulls,
				pulls.map((pull) => ({ ...failedRun(pull.number, at(3), base), id: pull.number })),
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(6));
		fix.round(8, fixScript("fixed.txt"));
		fix.round(
			9,
			`printf '[{"number":%s,"action":"handback","diagnosis":"the test asserts the old behavior","recommendation":"decide which behavior is right","log":[1,1]}]' "$2" > quest-land-result.json\n`,
		);
		fix.round(10, fixScript("fixed.txt"));
		// rind's fixers on 2026-11-15 failed so before Codex started: the host's launcher refused the upload.
		fix.round(
			11,
			"echo 'starting' \necho 'quest land check: upload exceeds 256 MiB <@maintainer>' >&2\necho 'upload exceeds 256 MiB <@maintainer>' >&3\nexit 1\n",
		);
		fix.round(13, fixScript("fixed.txt"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 8 failed_checks fix",
			"removed 9 failed_checks fix",
			"removed 10 failed_checks fix",
			"removed 11 failed_checks fix",
			"removed 13 failed_checks fix",
			"removed 14 failed_checks fix",
			"fixing 8",
			"fixing 9",
			"fixing 10",
			"fixing 11",
			"fixing 13",
			"dropped 14 retargeted",
		]);
		await exited(state, 5);
		// 13 was retargeted while its fixer ran.
		pulls[4].base = "release";
		// While the fixers ran, a writer pushed to 8, and a maintainer enqueued 10 again, which the queue
		// dropped again before the watcher collected the first round.
		const pushed = repo.push(8, { "feature.txt": "newer\n" });
		pulls[2].enqueues.push({ createdAt: at(7), actor: "maintainer" });
		pulls[2].removals.push({
			id: "R10b",
			createdAt: at(8),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before: again,
		});
		github.runs.push({ ...failedRun(10, at(7), base), id: 100 });
		github.now = Date.parse(at(9));
		fix.round(10, flakyScript);
		expect((await watchPass(REPOSITORY, { state }, deps(github), context)).sort()).toEqual([
			"dropped 10 ended",
			"dropped 13 ended",
			"dropped 8 ended",
			"fixing 10",
			"handback 11",
			"handback 9",
			"removed 10 failed_checks fix",
		]);
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-8")).toBe(pushed);
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-10")).toBe(again);
		expect(github.mutations).toEqual([]);
		expect(github.comments[8].at(-1)!.body).toContain(`its head moved to ${pushed} while the fixer ran`);
		expect(github.comments[13].at(-1)!.body).toContain("it was retargeted to `release` while the fixer ran");
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-13")).toBe(retargeted);
		expect(fix.calls().some((call) => call.endsWith(" 14"))).toBe(false);
		expect(github.comments[10].at(-1)!.body).toContain("the pick it was fixing ended");
		const handback = github.comments[9].at(-1)!.body;
		expect(handback).toContain(
			"Claude land fixer: `the test asserts the old behavior. Recommendation: decide which behavior is right`",
		);
		expect(handback).toContain("<pre>The merge queue removed");
		expect(history(state, 9)!.rounds).toMatchObject([{ outcome: "handback" }]);
		// A crash ends the pick too, with a round of its own.
		// Its handback names the crash and the wrapper's own error as the reason, recommends repairing the wrapper,
		// quotes the gate's failure, then the fixer's output, escaped.
		const crash = github.comments[11].at(-1)!.body;
		expect(crash).toContain(
			"Claude land fixer: `fixer crashed (exit 1): upload exceeds 256 MiB &lt;[at]maintainer>. Recommendation: repair the land fixer's wrapper on the watcher's host, then pick it again.`",
		);
		expect(crash).toContain("running tests\nFAIL queue.test.ts");
		expect(crash).toContain(
			"The fixer's output ended with:\n\n<pre>starting\nquest land check: upload exceeds 256 MiB &lt;@maintainer></pre>",
		);
		expect(history(state, 11)!.rounds).toMatchObject([
			{ outcome: "handback", before: crashed, failure: "Check / test: just test" },
		]);
		// The newer pick of 10 starts its own history and round; 8, 9 and 11 are not taken again.
		expect(history(state, 10)).toEqual({ pick: at(7), rounds: [] });
		await exited(state);
		github.now = Date.parse(at(10));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 10 ${again}`]);
		expect(history(state, 10)!.rounds).toMatchObject([{ outcome: "flaky" }]);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
	});

	test.each(["stale request", "already merged"])(
		"collects a fixer round after landing reports %s",
		async (outcome) => {
			const { repo, state, fix, context } = setup();
			const old = repo.pull(5, { "feature.txt": "new\n" });
			const pull: Pull = {
				number: 5,
				head: old,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{ id: "R5", createdAt: at(4), reason: "failed_checks", actor: "github-merge-queue", before: old },
				],
			};
			const github: World = {
				...world([pull], [failedRun(5, at(3), repo.main())]),
				origin: repo.origin,
				now: Date.parse(at(5)),
				onLandingState: (pull) => {
					if (outcome === "already merged") pull.state = "MERGED";
					else {
						// GitHub left the old request armed even after the fixer published a new head.
						pull.armed = at(2);
						pull.pushes = [
							{ sha: old, at: at(1) },
							{ sha: headOf(github, pull), at: at(5) },
						];
					}
				},
			};
			fix.round(
				5,
				fixScript("fixed.txt").replace('"reason":', '"comment":"The fixer added the missing file.","reason":'),
			);
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 5 failed_checks fix",
				"fixing 5",
			]);
			await exited(state);
			github.now = Date.parse(at(6));
			const result = await watchPass(REPOSITORY, { state }, deps(github), context);
			expect(github.mutations).toEqual([]);
			if (outcome === "stale request") {
				expect(result).toContain("handback 5");
				expect(github.comments[5].at(-1)!.body).toContain("disarm auto-merge and land it again");
				expect(history(state, 5)!.rounds).toMatchObject([{ outcome: "handback" }]);
			} else {
				expect(result).toContain("dropped 5 closed");
				expect(github.comments[5].at(-1)!.body).toContain("The fixer added the missing file.");
				expect(github.comments[5].some((comment) => comment.body.includes("armed auto-merge"))).toBe(false);
			}
		},
	);

	test("a round whose handback GitHub keeps refusing is set aside, and frees its fixer slot", async () => {
		const { repo, state, fix, context } = setup(1);
		const base = repo.main();
		const removed = (number: number, minute: number): Pull => {
			const head = repo.pull(number, { [`feature-${number}.txt`]: "new\n" });
			return {
				number,
				head,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{
						id: `R${number}`,
						createdAt: at(minute),
						reason: "failed_checks",
						actor: "github-merge-queue",
						before: head,
					},
				],
			};
		};
		const github = {
			...world(
				[removed(5, 4), removed(6, 5)],
				[failedRun(5, at(3), base), { ...failedRun(6, at(3), base), id: 8 }],
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(6));
		fix.round(
			5,
			`printf '[{"number":%s,"action":"handback","diagnosis":"the test asserts the old behavior","recommendation":"decide which behavior is right"}]' "$2" > quest-land-result.json\n`,
		);
		fix.round(6, flakyScript);
		// One fixer slot: 6 waits for 5's.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"removed 6 failed_checks fix",
			"fixing 5",
		]);
		await exited(state);
		// GitHub refuses every comment on 5, so its handback never posts.
		const refusing = () => {
			const dependencies = deps(github);
			const original = dependencies.fetch;
			dependencies.fetch = (async (input, init) => {
				if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/issues/5/comments"))
					return Response.json({ message: "refused" }, { status: 422 });
				return original(input, init);
			}) as typeof fetch;
			return dependencies;
		};
		for (let pass = 1; pass < COLLECTION_ATTEMPTS; pass++) {
			// A fast active tick 5s after a failure does not burn another collection attempt.
			if (pass > 1) {
				github.now += 5_000;
				expect(readyFixes(state, github.now)).toBe(false);
				expect(await watchPass(REPOSITORY, { state }, refusing(), context)).toEqual([]);
				github.now += IDLE_DELAY;
			}
			expect(await watchPass(REPOSITORY, { state }, refusing(), context)).toEqual([]);
		}
		expect(fix.calls()).toHaveLength(1);
		github.now += 5_000;
		expect(readyFixes(state, github.now)).toBe(false);
		expect(await watchPass(REPOSITORY, { state }, refusing(), context)).toEqual([]);
		github.now += IDLE_DELAY;
		expect(await watchPass(REPOSITORY, { state }, refusing(), context)).toEqual(["set aside 5", "fixing 6"]);
		expect(
			readdirSync(state).filter((name) => name.startsWith("watch-job-") && name.endsWith(".json")),
		).toHaveLength(1);
		await exited(state);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			`requeued 6 ${github.pulls[1].head}`,
		]);
	});
	test("a held PR is neither fixed nor re-enqueued, whenever the hold is taken", async () => {
		const { repo, state, fix, context } = setup(3);
		const base = repo.main();
		const heads = new Map(
			[5, 6, 7, 8, 9].map((number) => [number, repo.pull(number, { [`f-${number}.txt`]: "new\n" })]),
		);
		const removed = (number: number, labels?: string[]): Pull => ({
			number,
			head: heads.get(number)!,
			labels,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{
					id: `R${number}`,
					createdAt: at(5),
					reason: "failed_checks",
					actor: "github-merge-queue",
					before: heads.get(number),
				},
			],
		});
		// 5 is held when the queue drops it.
		const pulls = [removed(5, ["quest:active"]), removed(6), removed(7), removed(8), removed(9)];
		const github = {
			...world(
				pulls,
				pulls.map((pull) => ({ ...failedRun(pull.number, at(3), base), id: pull.number })),
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(6));
		fix.round(6, fixScript("fixed.txt"));
		fix.round(7, fixScript("fixed.txt"));
		fix.round(8, flakyScript);
		// Each hold the watcher sees ends the pick, and its comment is best-effort: GitHub refuses 5's here,
		// and 7's below, and neither is retried once the hold clears.
		github.refuse = ["A hold keeps this pull request"];
		// Three fixer slots: 9 waits.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(/^quest land watch: hold comment on 5 not posted: /),
			"removed 5 failed_checks held",
			"removed 6 failed_checks fix",
			"removed 7 failed_checks fix",
			"removed 8 failed_checks fix",
			"removed 9 failed_checks fix",
			"fixing 6",
			"fixing 7",
			"fixing 8",
		]);
		// A crash before the pass marked 5's removal handled: its recorded hold still ends the pick once it
		// clears, and the pass that handles it again posts the removal's comment.
		pulls[0].labels = [];
		const progress = join(state, "watch.json");
		const { handled, ...rest } = JSON.parse(readFileSync(progress, "utf8"));
		writeFileSync(progress, JSON.stringify({ ...rest, handled: { ...handled, 5: {} } }));
		await exited(state, 3);
		// A session takes 6 while the watcher validates its fix, 7 right after the watcher pushes its fix,
		// 8 while its fixer runs, and 9 while it waits.
		const reads = new Map<number, number>();
		const takeAt = new Map([
			[6, 2],
			[7, 3],
		]);
		github.onPull = (pull) => {
			const read = (reads.get(pull.number) ?? 0) + 1;
			reads.set(pull.number, read);
			if (takeAt.get(pull.number) === read) pull.labels = [...(pull.labels ?? []), "quest:active"];
		};
		pulls[3].labels = ["quest:active"];
		pulls[4].labels = ["quest:active"];
		github.refuse = ["#7 quest land watch: A hold keeps this pull request"];
		github.now = Date.parse(at(7));
		expect((await watchPass(REPOSITORY, { state }, deps(github), context)).sort()).toEqual([
			"dropped 6 held",
			"dropped 7 held",
			"dropped 8 held",
			"dropped 9 held",
			"removed 5 failed_checks held",
		]);
		expect(github.mutations).toEqual([]);
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-6")).toBe(heads.get(6));
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-7")).not.toBe(heads.get(7));
		expect(
			fix
				.calls()
				.map((call) => call.split(" ").at(-1))
				.sort(),
		).toEqual(["6", "7", "8"]);
		for (const pull of pulls) expect(history(state, pull.number)).toBeUndefined();
		expect(readRemoval(state, 5)!.verdict).toBe("held");
		expect(readRemoval(state, 9)!.taken).toBe("held");

		// The holds clear: nothing is fixed, re-enqueued, or commented again.
		github.onPull = undefined;
		for (const pull of pulls) pull.labels = [];
		github.now = Date.parse(at(8));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.mutations).toEqual([]);
		const held = (number: number) =>
			(github.comments[number] ?? []).filter((comment) => comment.body.includes(HELD)).length;
		expect([5, 6, 7, 8, 9].map(held)).toEqual([1, 1, 0, 1, 1]);
		// 8's round is not applied, as one whose pick ended is not: its flaky verdict does not count, and its
		// fixer's note is not posted, so the hold's comment is the only one after the removal's.
		expect(readFlaky(state)).toEqual([]);
		expect(github.comments[8]).toHaveLength(2);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
	});

	test("parks a cause: base PR until the base advances, suppresses duplicate fixers, and preserves REQUEUE_LIMIT", async () => {
		const { repo, state, fix, context } = setup();
		const goodBase = repo.main();
		const unrelatedGreen = repo.advance({ "cache.txt": "ok\n" });
		const forkGreen = repo.advance({ "another.txt": "ok\n" });
		repo.advance({ "broken.ts": "const x: number = 'bad';\n" });
		const brokenBase = repo.main();
		const heads = [5, 6, 7, 8].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const gateRun = (number: number, id: number, created: string, log: string): Run => ({
			id,
			workflow_id: 99,
			name: "Queue build",
			head_branch: `gh-readonly-queue/main/pr-${number}-${brokenBase}`,
			head_sha: GROUP,
			created_at: created,
			conclusion: "failure",
			jobs: [
				{
					id: id * 10,
					name: "Build",
					status: "completed",
					conclusion: "failure",
					steps: [{ name: "Check and test", conclusion: "failure" }],
					log,
				},
			],
		});
		const greenMainRun: Run = {
			id: 1,
			name: "Queue build",
			workflow_id: 99,
			event: "merge_group",
			head_repository: { full_name: "upstream/project" },
			head_branch: `gh-readonly-queue/main/pr-3-${BASE}`,
			head_sha: goodBase,
			created_at: at(-10),
			conclusion: "success",
			jobs: [],
		};
		const pull5: Pull = {
			number: 5,
			head: heads[0],
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{ id: "R5", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue", before: heads[0] },
			],
		};
		const github = {
			...world(
				[pull5],
				[
					greenMainRun,
					{
						...greenMainRun,
						id: 2,
						workflow_id: 100,
						event: "push",
						head_branch: "main",
						head_sha: unrelatedGreen,
						created_at: at(-9),
					},
					{
						...greenMainRun,
						id: 3,
						head_sha: forkGreen,
						created_at: at(-8),
						head_repository: { full_name: "fork/project" },
					},
					gateRun(5, 50, at(3), "quest: tsc failed in 1.2s: exit 1\n"),
				],
			),
			origin: repo.origin,
		};
		fix.round(5, requeueScript("base", "[tests.tsc]"));
		github.now = Date.parse(at(6));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"fixing 5",
		]);
		await exited(state);
		github.now = Date.parse(at(8));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`parked 5 ${brokenBase}`]);
		expect(github.mutations).toEqual([]);
		const parkComment5 = github.comments[5].at(-1)!.body;
		expect(parkComment5).toContain(`parked this pull request without re-enqueuing it`);
		expect(parkComment5).toContain(brokenBase.slice(0, 12));
		expect(parkComment5).toContain(`${goodBase.slice(0, 12)}..${brokenBase.slice(0, 12)}`);
		expect(parkComment5).not.toContain("<!-- quest land:");

		// A second PR failing the same confirmed (baseSha, [tests.tsc]) parks immediately with zero fixer spawns.
		// A third PR failing a different task (format) still gets its own fixer, and a merge conflict is not paused.
		const pull6: Pull = {
			number: 6,
			head: heads[1],
			enqueues: [{ createdAt: at(7), actor: "maintainer" }],
			removals: [
				{ id: "R6", createdAt: at(9), reason: "failed_checks", actor: "github-merge-queue", before: heads[1] },
			],
		};
		const pull7: Pull = {
			number: 7,
			head: heads[2],
			enqueues: [{ createdAt: at(7), actor: "maintainer" }],
			removals: [
				{ id: "R7", createdAt: at(10), reason: "failed_checks", actor: "github-merge-queue", before: heads[2] },
			],
		};
		const pull8: Pull = {
			number: 8,
			head: heads[3],
			enqueues: [{ createdAt: at(7), actor: "maintainer" }],
			removals: [
				{
					id: "R8",
					createdAt: at(11),
					reason: "merge_conflict",
					actor: "github-merge-queue",
					before: heads[3],
				},
			],
		};
		github.pulls.push(pull6, pull7, pull8);
		github.runs.push(
			gateRun(6, 60, at(8), "quest: tsc failed in 0.9s: exit 1\n"),
			gateRun(7, 70, at(9), "quest: format failed in 0.4s: exit 1\n"),
		);
		fix.round(7, requeueScript("flaky", "[tests.format]"));
		github.now = Date.parse(at(12));
		const pass2 = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(pass2).toContain(`parked 6 ${brokenBase}`);
		expect(pass2).toContain("fixing 7");
		expect(pass2.some((line) => line.startsWith("requeued 8 "))).toBe(true);
		// PR 6 never spawned a fixer.
		await exited(state);
		expect(fix.calls().map((call) => call.split(" ").at(-1))).toEqual(["5", "7"]);
		github.now = Date.parse(at(13));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 7 ${heads[2]}`]);

		// Restart while base is still broken: parked PRs stay parked with no duplicate comments.
		const comments5Before = github.comments[5].length;
		const comments6Before = github.comments[6].length;
		github.now = Date.parse(at(14));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.comments[5]).toHaveLength(comments5Before);
		expect(github.comments[6]).toHaveLength(comments6Before);

		// Once main advances, parked PRs automatically requeue without counting toward REQUEUE_LIMIT.
		repo.advance({ "broken.ts": "const x: number = 1;\n" });
		const healedBase = repo.main();
		github.now = Date.parse(at(15));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			`requeued 5 ${heads[0]}`,
			`requeued 6 ${heads[1]}`,
		]);
		expect(github.comments[5].at(-1)!.body).toContain(
			`advanced past ${brokenBase.slice(0, 12)} to ${healedBase.slice(0, 12)}`,
		);
		// Parked base rounds do not consume the PR's REQUEUE_LIMIT flaky budget.
		for (let round = 1; round <= REQUEUE_LIMIT; round++) {
			pull5.queued = undefined;
			pull5.removals.push({
				id: `RF${round}`,
				createdAt: at(20 + round * 4),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: heads[0],
			});
			github.runs.push({ ...failedRun(5, at(19 + round * 4), healedBase), id: 200 + round });
			fix.round(5, requeueScript("flaky", "flaky test"));
			github.now = Date.parse(at(21 + round * 4));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 5 failed_checks fix",
				"fixing 5",
			]);
			await exited(state);
			github.now = Date.parse(at(22 + round * 4));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				round < REQUEUE_LIMIT ? `requeued 5 ${heads[0]}` : "handback 5",
			]);
		}
	});

	test("matching PR failures without a base verdict run separate fixers", async () => {
		for (const mode of ["coarse", "matching-task"] as const) {
			const { repo, state, fix, context } = setup();
			const base = repo.main();
			const heads = [5, 6].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
			const log = mode === "coarse" ? "build failed with exit 1\n" : "quest: tsc failed in 1.0s: exit 1\n";
			const gateRun = (number: number, id: number, created: string): Run => ({
				id,
				name: "Queue build",
				head_branch: `gh-readonly-queue/main/pr-${number}-${base}`,
				head_sha: GROUP,
				created_at: created,
				conclusion: "failure",
				jobs: [
					{
						id: id * 10,
						name: "Build",
						status: "completed",
						conclusion: "failure",
						steps: [{ name: "Check and test", conclusion: "failure" }],
						log,
					},
				],
			});
			const pulls: Pull[] = [5, 6].map((number, index) => ({
				number,
				head: heads[index],
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [
					{
						id: `R${number}`,
						createdAt: at(4 + index),
						reason: "failed_checks",
						actor: "github-merge-queue",
						before: heads[index],
					},
				],
			}));
			const github = {
				...world(pulls, [gateRun(5, 50, at(3)), gateRun(6, 60, at(4))]),
				origin: repo.origin,
			};
			fix.round(5, requeueScript("flaky", "pr-5-only"));
			fix.round(6, requeueScript("flaky", "pr-6-only"));
			github.now = Date.parse(at(6));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				"removed 5 failed_checks fix",
				"removed 6 failed_checks fix",
				"fixing 5",
				"fixing 6",
			]);
			await exited(state, 2);
			github.now = Date.parse(at(7));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
				`requeued 5 ${heads[0]}`,
				`requeued 6 ${heads[1]}`,
			]);
		}
	});

	test("parked picks survive transient errors and stale picks never resume", async () => {
		const { repo, state, fix, context } = setup();
		const brokenBase = repo.main();
		const heads = [5, 6, 7, 8, 9].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const pulls: Pull[] = [5, 6, 7, 8, 9].map((number, index) => ({
			number,
			head: heads[index],
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [
				{
					id: `R${number}`,
					createdAt: at(2 + index),
					reason: "failed_checks",
					actor: "github-merge-queue",
					before: heads[index],
				},
			],
		}));
		const runs: Run[] = [5, 6, 7, 8, 9].map((number, index) => ({
			...failedRun(number, at(1 + index), brokenBase),
			id: 10 + index,
		}));
		const github = { ...world(pulls.slice(0, 1), runs), origin: repo.origin };
		fix.round(5, requeueScript("base", "Check / test"));
		github.now = Date.parse(at(10));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("fixing 5");
		await exited(state);
		github.now = Date.parse(at(11));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`parked 5 ${brokenBase}`]);
		github.pulls.push(...pulls.slice(1));
		github.now = Date.parse(at(12));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual(
			expect.arrayContaining([6, 7, 8, 9].map((n) => `parked ${n} ${brokenBase}`)),
		);
		expect(fix.calls()).toHaveLength(1);

		repo.push(6, { "feature-6.txt": "updated\n" });
		pulls[2].labels = ["quest:active"];
		pulls[3].state = "CLOSED";
		pulls[4].base = "release";
		github.now = Date.parse(at(13));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"dropped 6 ended",
			"dropped 7 held",
			"dropped 8 closed",
			"dropped 9 ended",
		]);
		expect(github.comments[7].at(-1)!.body).toContain(HELD);

		// More failed collections than an ordinary fixer gets, spanning both the hold and its resume.
		for (let minute = 14; minute < 18; minute++) {
			if (minute === 16) repo.advance({ "fix.txt": "healed\n" });
			let unreadable = true;
			github.unreadable = (pull) => {
				if (pull.number !== 5 || !unreadable) return false;
				unreadable = false;
				return true;
			};
			github.now = Date.parse(at(minute));
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
			expect(unreadable).toBe(false);
		}
		github.unreadable = undefined;
		github.now = Date.parse(at(18));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([`requeued 5 ${heads[0]}`]);
		expect(github.mutations).toEqual([`enqueuePullRequest 5 ${heads[0]}`]);
		expect(github.comments[5].filter((comment) => comment.body.includes("parked this pull request"))).toHaveLength(
			1,
		);
	});
});

test("broken-base matching uses queue task and test details and skips coarse wrapper-only failures", () => {
	const state = tempDir();
	const path = join(state, "build.log");
	const jobs = [{ workflow: "Queue build", name: "Build", step: "Check and test", url: "", conclusion: "failure" }];
	const parse = (log: string) => {
		writeFileSync(path, log);
		return extractDropSignature(jobs, path)!;
	};
	const coarse = parse("plain exit 1\n");
	recordBrokenBase(state, { baseSha: BASE, signature: coarse, failure: "wrapper" });
	expect(findBrokenBase(state, BASE, coarse)).toBeUndefined();

	const failed = parse("test | (fail) suite > alpha [12ms]\nquest: test failed in 1.0s: exit 1\n");
	recordBrokenBase(state, { baseSha: BASE, signature: failed, failure: "alpha" });
	const replay = parse(
		"test | (fail) suite > alpha [8ms]\n::error::[tests.test] test failed\n== The pull request's own checks on deadbeef ==\nquest: format failed in 0.5s: exit 1\n",
	);
	expect(findBrokenBase(state, BASE, replay)?.failure).toBe("alpha");
	const different = parse("test | (fail) suite > beta [9ms]\nquest: test failed in 0.9s: exit 1\n");
	expect(findBrokenBase(state, BASE, different)).toBeUndefined();

	const annotation = parse("2026-12-10T12:00:00Z ##[error]Missing base dependency\n");
	recordBrokenBase(state, { baseSha: BASE, signature: annotation, failure: "missing base dependency" });
	expect(findBrokenBase(state, BASE, annotation)?.failure).toBe("missing base dependency");
	expect(findBrokenBase(state, BASE, parse("##[error]Invalid dependency in this pull request\n"))).toBeUndefined();
	expect(findBrokenBase(state, BASE, parse("##[error]Process completed with exit code 1.\n"))).toBeUndefined();
});

test("a flaky test's follow-up quest is named for the test and written from a fixed template", () => {
	expect(flakyName("cargo test -p moq-relay: interop::render_timeout")).toBe("render-timeout");
	expect(flakyName("test/review.test.ts > a reviewer's usage limit exits 3")).toBe("a-reviewers-usage-limit-exits-3");
	expect(flakyName("x".repeat(30) + " " + "y".repeat(40))).toBe("x".repeat(30));
	expect(flakyName("::")).toBe("test");
	const quest = flakyQuest("just test: `render_timeout`", [
		"https://github.com/o/r/actions/runs/1/job/2",
		"https://github.com/o/r/actions/runs/1/job/2",
		"https://evil.example/x",
		"https://github.com/o/r/actions/runs/1/job/3)[x](https://evil.example",
	]);
	expect(quest).toBe(`# [S] Fix the flaky test render-timeout

## Goal

Fix \`just test: render_timeout\` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one \`merge_group\` build.

Failing jobs:

- [Job 1](https://github.com/o/r/actions/runs/1/job/2)
`);
});

describe("adaptive active-build polling", () => {
	test("watchPass reports active while a PR is in GitHub's merge queue or a fixer is running, and idle when clear", async () => {
		const state = tempDir();
		const github = world([{ number: 1, head: HEAD, removals: [], enqueues: [], queued: at(0) }]);
		const active = await runWatchPass(REPOSITORY, { state }, deps(github));
		expect(active.state).toBe("active");
		expect(active.inQueue).toBe(true);

		github.pulls = [];
		const idle = await runWatchPass(REPOSITORY, { state }, deps(github));
		expect(idle.state).toBe("idle");
		expect(idle.inQueue).toBe(false);

		// A recorded fixer job keeps watchPass active when a fixer is configured, and idle when not.
		writeFileSync(
			join(state, "watch-job-1.json"),
			JSON.stringify({ pid: process.pid, checkout: join(state, "c"), entry: { number: 1 } }),
		);
		const withoutFixer = await runWatchPass(REPOSITORY, { state }, deps(github));
		expect(withoutFixer.state).toBe("idle");
		const withFixer = await runWatchPass(REPOSITORY, { state }, deps(github), {
			root: privateRepository(state),
			fixer: "/bin/true",
			jobs: 1,
			effort: "low",
			timeout: 60,
			tags: [],
			branches: [],
			token: async () => "tok",
			read: async () => "",
		});
		expect(withFixer.state).toBe("active");
		expect(withFixer.inQueue).toBe(false);
	});

	test("own-queue daemonLoop polls active builds every 5s with conditional 304s, wakes immediately on check completion, and respects rate-limit and error backoff", async () => {
		const { forge, queue } = queueSetup();
		forge.pull("Fast land", { "fast.txt": "ok\n" });
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const delays: number[] = [];
		const warnings: string[] = [];
		const limits = new Map<string, RateLimit>();
		const requests: { method: string; path: string; status: number; ifNoneMatch: string | null }[] = [];
		const baseDeps = await forge.deps(watchPermissions(false, true).api);
		const cache = memoryResponseCache();
		let failNext = false;
		let simulatedQuota: { remaining: number; limit: number } = { remaining: 4800, limit: 5000 };
		const trackedDeps: GitHubDependencies = {
			...baseDeps,
			cache,
			now: () => clock,
			warn: (line) => warnings.push(line),
			sleep: async (ms) => {
				delays.push(ms);
				clock += ms;
			},
			fetch: (async (input, init) => {
				const req = new Request(input, init);
				const res = await baseDeps.fetch(input, init);
				const headers = new Headers(res.headers);
				headers.set("x-ratelimit-resource", "core");
				headers.set("x-ratelimit-limit", String(simulatedQuota.limit));
				headers.set("x-ratelimit-remaining", String(simulatedQuota.remaining));
				headers.set("x-ratelimit-reset", String(Math.floor((clock + 3600_000) / 1000)));
				recordRateLimit(limits, headers);
				const url = new URL(req.url);
				requests.push({
					method: req.method,
					path: url.pathname,
					status: res.status,
					ifNoneMatch: req.headers.get("if-none-match"),
				});
				return new Response(res.status === 304 ? null : await res.text(), {
					status: res.status,
					statusText: res.statusText,
					headers,
				});
			}) as typeof fetch,
		};
		queue.token = async () => trackedDeps.token;
		const iteration = createWatchIteration({
			repository: FORGE_REPOSITORY,
			base: "main",
			state: queue.state,
			probe: trackedDeps,
			deps: trackedDeps,
			ownDeps: trackedDeps,
			queue,
			warn: (line) => warnings.push(line),
		});

		let ticks = 0;
		let graphqlBeforePolls = 0;
		await daemonLoop(
			async () => {
				ticks++;
				if (failNext) {
					failNext = false;
					throw new Error("simulated pass failure");
				}
				const result = await iteration();
				forge.settle();
				if (ticks === 1) {
					// Tick 1: started build -> active, sleeps 5s.
					expect(result).toBe("active");
					const sha = queued(forge)!;
					(forge.repo.commitRuns ??= {})[sha] = [];
					graphqlBeforePolls = requests.filter((r) => r.path === "/graphql").length;
					// Drop remaining quota to 20% before tick 2's poll so tick 2 backs off to 10s.
					simulatedQuota = { remaining: 1000, limit: 5000 };
				} else if (ticks === 2) {
					// Tick 2: lightweight REST poll (200 with ETag), zero GraphQL calls; sleeps 10s due to 20% quota.
					expect(result).toBe("active");
					expect(requests.filter((r) => r.path === "/graphql").length).toBe(graphqlBeforePolls);
					simulatedQuota = { remaining: 4800, limit: 5000 };
				} else if (ticks === 3) {
					// Tick 3: conditional If-None-Match gets 304 Not Modified, zero GraphQL calls; sleeps 5s again.
					expect(result).toBe("active");
					expect(requests.filter((r) => r.path === "/graphql").length).toBe(graphqlBeforePolls);
					const lastCheckRuns = requests.filter((r) => r.path.endsWith("/check-runs")).at(-1);
					expect(lastCheckRuns?.status).toBe(304);
					expect(lastCheckRuns?.ifNoneMatch).toBeTruthy();
					// Now checks pass! Next tick wakes immediately to full pass and lands.
					report(forge, "SUCCESS");
				} else if (ticks === 4) {
					// Tick 4: lightweight poll sees check completion -> immediately runs full pass -> lands -> immediate (0ms sleep)!
					expect(result).toBe("immediate");
					expect(warnings.some((w) => w.startsWith("landed 1 "))).toBe(true);
				} else if (ticks === 5) {
					// Tick 5: immediate post-land refresh pass -> queue is now empty -> idle (60s sleep)!
					expect(result).toBe("idle");
					// Trigger consecutive pass failures on ticks 6-7 to verify exponential backoff (1s, 2s).
					failNext = true;
				}
				return result;
			},
			trackedDeps,
			() => ticks >= 6,
			() => activePollDelay(limits.values(), clock),
		);
		// The landing waits one settling pause for GitHub to mark the moved branch's PR merged.
		expect(delays).toEqual([ACTIVE_MIN_DELAY, ACTIVE_MAX_DELAY, ACTIVE_MIN_DELAY, 500, IDLE_DELAY, 1000]);
	});

	test("own-queue daemon runs a safety-net full pass after 60s even when check state has not changed, and never skips an immediate post-land pass while a fixer runs", async () => {
		const { forge, queue } = queueSetup();
		forge.pull("First", { "first.txt": "1\n" });
		forge.pull("Second", { "second.txt": "2\n" });
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const baseDeps = await forge.deps(watchPermissions(false, true).api);
		let graphqlCount = 0;
		const trackedDeps: GitHubDependencies = {
			...baseDeps,
			cache: memoryResponseCache(),
			now: () => clock,
			warn: () => {},
			sleep: async () => {},
			fetch: (async (input, init) => {
				const url = new URL(new Request(input, init).url);
				if (url.pathname === "/graphql") graphqlCount++;
				return baseDeps.fetch(input, init);
			}) as typeof fetch,
		};
		queue.token = async () => trackedDeps.token;
		const fix: FixContext = {
			root: queue.root,
			fixer: "/bin/true",
			jobs: 1,
			effort: "low",
			timeout: 60,
			tags: [],
			branches: [],
			token: queue.token,
			read: queue.read,
		};
		const iteration = createWatchIteration({
			repository: FORGE_REPOSITORY,
			base: "main",
			state: queue.state,
			probe: trackedDeps,
			deps: trackedDeps,
			ownDeps: trackedDeps,
			queue,
			fix,
			warn: () => {},
		});

		expect(await iteration()).toBe("active");
		forge.settle();
		const sha1 = queued(forge)!;
		(forge.repo.commitRuns ??= {})[sha1] = [];
		const afterFirstFull = graphqlCount;

		// At +5s: lightweight REST probe only, zero GraphQL calls.
		clock += 5_000;
		expect(await iteration()).toBe("active");
		expect(graphqlCount).toBe(afterFirstFull);

		// At +60s: safety-net full pass runs even though checks are unchanged.
		clock += 55_000;
		expect(await iteration()).toBe("active");
		expect(graphqlCount).toBeGreaterThan(afterFirstFull);

		// Simulate an active background fixer running alongside PR 1 landing.
		writeFileSync(
			join(queue.state, "watch-job-99.json"),
			JSON.stringify({
				pid: process.pid,
				started: clock,
				checkout: join(queue.state, "c"),
				entry: { number: 99 },
			}),
		);
		clock += 5_000;
		report(forge, "SUCCESS");
		expect(await iteration()).toBe("immediate");
		forge.settle();

		// Immediate follow-up pass at +0ms must run a full pass (starting PR 2), not fast-path on the running fixer.
		expect(await iteration()).toBe("active");
		forge.settle();
		expect(queued(forge)).toBeTruthy();
	});

	test("paused non-handback fixer results and retry-cooling jobs do not trigger fast wakeups", () => {
		const state = tempDir();
		const now = Date.parse("2026-04-12T12:00:00Z");
		const pauseUntil = new Date(now + 30 * 60_000).toISOString();
		writeFileSync(
			join(state, "runner-health.json"),
			JSON.stringify({
				seen: {},
				paused: {
					runner: "r1",
					since: new Date(now).toISOString(),
					until: pauseUntil,
					numbers: [1, 2],
					failure: "disk full",
				},
			}),
		);
		const jobPath = join(state, "watch-job-10.json");
		writeFileSync(
			jobPath,
			JSON.stringify({
				pid: process.pid,
				checkout: join(state, "c"),
				entry: { number: 10 },
				result: { number: 10, action: "fixed", head: "a".repeat(40) },
			}),
		);
		writeFileSync(`${jobPath}.exit`, "0");
		// While the runner pause holds, a collected non-handback result neither triggers fast wakeups nor stays active.
		expect(readyFixes(state, now)).toBe(false);
		expect(activeFixes(state, now)).toBe(false);
		// Once the runner pause expires, it wakes immediately to collect and requeue.
		expect(readyFixes(state, Date.parse(pauseUntil) + 1)).toBe(true);
		expect(activeFixes(state, Date.parse(pauseUntil) + 1)).toBe(true);

		// A failed collection in its 60s retry cooldown also suppresses fast wakeups until 60s elapse.
		writeFileSync(
			jobPath,
			JSON.stringify({
				pid: process.pid,
				checkout: join(state, "c"),
				entry: { number: 10 },
				handback: "comment failed",
				failures: 1,
				failedAt: now,
			}),
		);
		expect(readyFixes(state, now + 5_000)).toBe(false);
		expect(activeFixes(state, now + 5_000)).toBe(false);
		expect(readyFixes(state, now + IDLE_DELAY)).toBe(true);
		expect(activeFixes(state, now + IDLE_DELAY)).toBe(true);
	});
});

/** `quest check`'s findings on the quest tree at `commit`. */
function findings(root: string, commit: string): string[] {
	const read = committedSources(root, commit, null);
	return checkDocs(
		read.sources.map((source) => parseDoc(source.path, source.text)),
		read.exists,
	).map((finding) => finding.message);
}

const RED_MANIFEST = `[tests.unit]
tier = "gate"
run = "true"

[tests.lint]
tier = "gate"
run = "true"

[tests.bench]
tier = "nightly"
release_gate = false
run = "true"

[tests.soak]
tier = "weekly"
run = "true"
`;

test("a red job's log names its release-gating suites by failed unit and test, and leaves out signal-only ones", () => {
	const parsed = parseQuestManifest(RED_MANIFEST);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	const log = [
		"quest: unit (packages/core, packages/cli) started",
		// A workspace task's batch prefixes its output with the task's name.
		"unit | (fail) queue > drops a stale head [3.00ms]",
		"bench | (fail) a signal-only benchmark [1ms]",
		'quest: unit:packages/core failed: junit.xml records failed testcases: "queue > keeps \\"order\\""',
		"quest: unit:packages/cli passed",
		"quest: bench failed",
		"quest: soak failed",
		"quest: gone failed",
		"quest: ran unit:packages/web (miss, failed)",
		"quest: 1 failed",
	].join("\n");
	expect(redSuites(log, parsed.manifest)).toEqual({
		suites: new Map([
			["unit", ["queue > drops a stale head", "queue > keeps order", "unit:packages/core", "unit:packages/web"]],
		]),
		units: 5,
		unknown: ["gone"],
	});
	// A quest lists them back as it wrote them, and an update changes nothing else a coordinator wrote.
	const seen = ["- [Nightly run 1 attempt 1](https://github.com/o/r/actions/runs/1) at `abc`"];
	const text = redQuest("unit", "main", ["a `b`", "c"], seen);
	expect(parseRedQuest(text)).toEqual({ failures: ["a b", "c"], seen });
	expect(text).toStartWith("# [S] Make the release-gating suite unit pass on main\n\n## Goal\n");
	const edited = text.replace("# [S]", "# [L]").replace("## Plan\n", "## Plan\n\nBisected to the queue rewrite.\n");
	const more = [...seen, "- [Nightly run 2 attempt 1](https://github.com/o/r/actions/runs/2) at `def`"];
	const updated = updateRedQuest(edited, ["a b", "c", "d"], more);
	expect(parseRedQuest(updated)).toEqual({ failures: ["a b", "c", "d"], seen: more });
	expect(updated).toBe(edited.replace("- `c`\n", "- `c`\n- `d`\n").replace(`${seen[0]}\n`, `${more.join("\n")}\n`));
	// A quest rewritten out of that form lists nothing to update.
	expect(parseRedQuest("# [S] Unit\n\n## Goal\n\nFix it.\n")).toBeNull();
});

describe.skipIf(process.platform === "win32")("the watcher's red suites", () => {
	function setup(files: Record<string, string | null> = {}) {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const context: FixContext = {
			root,
			fixer: fixer().wrapper,
			jobs: 1,
			effort: "high",
			tags: [],
			branches: [],
			timeout: 60,
			token: async () => "token",
			read: readRemote,
		};
		const land = (head: string) => git(repo.origin, "update-ref", "refs/heads/main", head);
		land(repo.pull(1, { "quest.toml": RED_MANIFEST, ...files }));
		// An open PR on main, so the first filing is numbered after it.
		const github = {
			...world([{ number: 1, head: repo.main(), branch: "main", removals: [], enqueues: [] }]),
			origin: repo.origin,
		};
		github.now = Date.parse(at(30));
		return { repo, state, context, github, land };
	}

	/** A scheduled run of workflow 1 on main's tip, each job failing with its log, or passing with none. */
	const scheduled = (id: number, sha: string, logs: Record<string, string | null>, attempt = 1): Run => ({
		id,
		name: "Nightly",
		event: "schedule",
		head_branch: "main",
		head_sha: sha,
		html_url: `https://github.com/upstream/project/actions/runs/${id}`,
		run_attempt: attempt,
		workflow_id: 1,
		created_at: at(id),
		conclusion: Object.values(logs).some((log) => log !== null) ? "failure" : "success",
		jobs: Object.entries(logs).map(([name, log], index) => ({
			id: id * 10 + index,
			name,
			status: "completed",
			conclusion: log === null ? "success" : "failure",
			log: log ?? "fine",
		})),
	});
	const red = (...tests: string[]) =>
		[...tests.map((test) => `unit | (fail) ${test} [1ms]`), "quest: unit:packages/core failed"].join("\n");

	test("a red release-gating suite is filed once in the first milestone, and updated only by a new failure", async () => {
		const { repo, state, context, github } = setup();
		const base = repo.main();
		// Both matrix legs fail the same test, alongside a signal-only and a weekly suite.
		github.runs.push(
			scheduled(10, base, {
				"windows / x64": `${red("render")}\nquest: bench failed`,
				"windows / arm64": `${red("render")}\nquest: soak failed`,
				lint: null,
			}),
		);
		const first = await watchPass(REPOSITORY, { state }, deps(github), context);
		const pull = github.pulls.find((item) => item.number === 2)!;
		expect(pull.branch).toMatch(/^quest-land\/red-unit-[0-9a-f]{12}$/);
		const head = git(repo.origin, "rev-parse", `refs/heads/${pull.branch}`);
		expect(first).toEqual([`red file unit ${head}: render, unit:packages/core`, "red filed unit 2"]);
		expect(git(repo.origin, "rev-parse", `${head}^`)).toBe(base);
		expect(git(repo.origin, "diff", "--name-only", base, head).split("\n")).toEqual([
			"quest/m0/red/README.md",
			"quest/m0/red/unit.md",
		]);
		const quest = git(repo.origin, "show", `${head}:quest/m0/red/unit.md`);
		expect(quest).toContain("- `render`\n- `unit:packages/core`");
		expect(quest).toContain(
			`- [Nightly run 10 attempt 1](https://github.com/upstream/project/actions/runs/10) at \`${base}\`: [windows / x64](https://github.com/upstream/project/actions/runs/10/job/100), [windows / arm64](https://github.com/upstream/project/actions/runs/10/job/101)`,
		);
		expect(pull.title).toBe("quest land: file the red suite unit");
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`]);
		// The filing adds no `quest check` finding.
		expect(findings(repo.origin, head)).toEqual(findings(repo.origin, base));

		// A restart reads nothing again, and a later run, or a rerun, failing the same files nothing.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		github.runs.push(scheduled(11, base, { "windows / x64": red("render") }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		// GitHub lists a run once, as its latest attempt.
		github.runs[github.runs.length - 1] = scheduled(11, base, { "windows / arm64": red("render") }, 2);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.pulls).toHaveLength(2);

		// A new failing test updates the open filing's pull request in place, which a push takes out of the queue.
		pull.queued = undefined;
		github.runs.push(scheduled(12, base, { "windows / x64": red("render", "resize") }));
		const updated = await watchPass(REPOSITORY, { state }, deps(github), context);
		const next = git(repo.origin, "rev-parse", `refs/heads/${pull.branch}`);
		expect(updated).toEqual([`red update unit ${next}: resize`, "red filed unit 2"]);
		expect(git(repo.origin, "rev-parse", `${next}^`)).toBe(base);
		expect(git(repo.origin, "show", `${next}:quest/m0/red/unit.md`)).toContain(
			"- `render`\n- `resize`\n- `unit:packages/core`",
		);
		expect(github.pulls).toHaveLength(2);
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`, `enqueuePullRequest 2 ${next}`]);
	});

	test("a landed red quest is updated by a new filing, a green run deletes nothing, and a deleted one is not refiled from a handled attempt", async () => {
		const { repo, state, context, github, land } = setup();
		const base = repo.main();
		github.runs.push(scheduled(10, base, { test: red("render") }));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		const filing = github.pulls.find((item) => item.number === 2)!;
		const filed = git(repo.origin, "rev-parse", `refs/heads/${filing.branch}`);
		// It lands, and the filing ends with it.
		land(filed);
		filing.state = "MERGED";
		filing.queued = undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readRed(state).filings).toEqual([]);

		// A green run deletes nothing.
		github.runs.push(scheduled(11, filed, { test: null }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(git(repo.origin, "cat-file", "-t", "refs/heads/main:quest/m0/red/unit.md")).toBe("blob");

		// A coordinator resizes the landed quest and notes what they found, which an update keeps.
		const resized = git(repo.origin, "show", `${filed}:quest/m0/red/unit.md`)
			.replace("# [S]", "# [L]")
			.replace("## Plan\n", "## Plan\n\nBisected to the queue rewrite.\n");
		land(repo.pull(15, { "quest/m0/red/unit.md": `${resized}\n` }));
		const edited = repo.main();
		// A new failing test on the landed quest opens one filing that updates it.
		github.runs.push(scheduled(12, edited, { test: red("resize") }));
		const update = await watchPass(REPOSITORY, { state }, deps(github), context);
		const second = github.pulls.find((item) => item.number === 3)!;
		const head = git(repo.origin, "rev-parse", `refs/heads/${second.branch}`);
		expect(update).toEqual([`red update unit ${head}: resize`, "red filed unit 3"]);
		expect(git(repo.origin, "diff", "--name-only", edited, head)).toBe("quest/m0/red/unit.md");
		const updated = git(repo.origin, "show", `${head}:quest/m0/red/unit.md`);
		expect(updated).toContain("- `render`\n- `resize`\n- `unit:packages/core`");
		expect(updated).toStartWith("# [L] ");
		expect(updated).toContain("## Plan\n\nBisected to the queue rewrite.\n");
		// While it is open, a coordinator edits the landed quest again, and a newer failure rebuilds the filing on
		// that text with both runs' failures.
		land(repo.pull(16, { "quest/m0/red/unit.md": `${resized.replace("# [L]", "# [XL]")}\n` }));
		second.queued = undefined;
		github.runs.push(scheduled(13, repo.main(), { test: red("scroll") }));
		const rebuilt = await watchPass(REPOSITORY, { state }, deps(github), context);
		const third = git(repo.origin, "rev-parse", `refs/heads/${second.branch}`);
		expect(rebuilt).toEqual([`red update unit ${third}: scroll`, "red filed unit 3"]);
		const merged = git(repo.origin, "show", `${third}:quest/m0/red/unit.md`);
		expect(merged).toStartWith("# [XL] ");
		expect(merged).toContain("- `render`\n- `resize`\n- `scroll`\n- `unit:packages/core`");
		expect(merged).toContain("runs/12)");
		// A maintainer closes it and deletes the quest; a rescan of the handled attempt files nothing.
		second.state = "CLOSED";
		second.queued = undefined;
		land(repo.pull(20, { "quest/m0/red/unit.md": null, "quest/m0/red/README.md": null }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readRed(state).filings).toEqual([]);
		// A rerun's failed attempt files it anew.
		github.runs[github.runs.length - 1] = scheduled(13, repo.main(), { test: red("resize") }, 2);
		const refiled = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(refiled).toEqual([
			expect.stringMatching(/^red file unit [0-9a-f]{40}: resize, unit:packages\/core$/),
			"red filed unit 4",
		]);
	});

	test("a red quest goes in the first milestone in path order, and a signal-only, weekly, or unattributable failure files nothing", async () => {
		const { repo, state, context, github } = setup({
			"quest/0.22.x/README.md": "# 0.22.x\n\n## Goal\n\nA release.\n",
		});
		const base = repo.main();
		github.runs.push(
			scheduled(10, base, {
				bench: "quest: bench failed",
				soak: "quest: soak failed",
				setup: "npm ERR! offline",
			}),
		);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"red unattributed https://github.com/upstream/project/actions/runs/10: the job setup",
		]);
		expect(github.pulls).toHaveLength(1);
		// Two suites failing in one run each cite only the job that failed them.
		github.runs.push(scheduled(11, base, { test: red("render"), lint: "quest: lint failed" }));
		const filed = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(filed).toEqual([
			expect.stringMatching(/^red file unit /),
			expect.stringMatching(/^red file lint /),
			"red filed unit 2",
			"red filed lint 3",
		]);
		const head = git(repo.origin, "rev-parse", `refs/heads/${github.pulls[1]!.branch}`);
		expect(git(repo.origin, "diff", "--name-only", base, head).split("\n")).toEqual([
			"quest/0.22.x/red/README.md",
			"quest/0.22.x/red/unit.md",
		]);
		expect(git(repo.origin, "show", `${head}:quest/0.22.x/red/unit.md`)).toEndWith(
			"at `" + base + "`: [test](https://github.com/upstream/project/actions/runs/11/job/110)",
		);
		const lint = git(repo.origin, "rev-parse", `refs/heads/${github.pulls[2]!.branch}`);
		expect(git(repo.origin, "show", `${lint}:quest/0.22.x/red/lint.md`)).toEndWith(
			"at `" + base + "`: [lint](https://github.com/upstream/project/actions/runs/11/job/111)",
		);
	});

	test("unreadable run history or membership fails loud and files nothing", async () => {
		const { repo, state, context, github, land } = setup();
		github.runsStatus = 403;
		const unread = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(unread).toEqual([expect.stringMatching(/^red unread: /)]);
		github.runsStatus = undefined;
		// A revision whose quest.toml does not parse names no suite.
		const broken = repo.pull(5, { "quest.toml": "[tests.unit]\ntier = 7\n" });
		land(broken);
		github.runs.push(scheduled(10, broken, { test: red("render") }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(
				/^red unfiled https:\/\/github\.com\/upstream\/project\/actions\/runs\/10: [0-9a-f]{40}'s quest\.toml does not parse/,
			),
		]);
		expect(github.pulls).toHaveLength(1);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
	});
});
