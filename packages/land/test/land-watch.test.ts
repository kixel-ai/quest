import { committedSources } from "@kixel-ai/quest-cli/quest/tree";
import { parse as parseDoc } from "@kixel-ai/quest-core/doc";
import { parseQuestManifest } from "@kixel-ai/quest-core/manifest";
import { check as checkDocs } from "@kixel-ai/quest-core/rules";
import { EJECTED } from "@kixel-ai/quest-github/land";
import { bodyDigest, reviewTarget } from "@kixel-ai/quest-github/review-trust";
import { parseQueue, type QueueEvent } from "@kixel-ai/quest-protocol/queue";
import { zip } from "@kixel-ai/quest-test-support/zip";
import { type Alert, Alerts, QUEUE_GRACE } from "../src/land-alerts";
import { carriedBy, jobsSection } from "../src/land-publish";
import { parseLandingReport, readLanding } from "../src/land-watch-landing";
import { failedUnits, parseRedQuest, readRed, redQuest, redSuites, updateRedQuest } from "../src/land-watch-red";

// `quest land watch` against a fake of the GitHub records it reads: merge queue events and `merge_group` builds.

import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CACHED_FLAKE,
	configure,
	GIT_SETTINGS,
	initRepository,
	readRemote,
	tempDir,
} from "@kixel-ai/quest-cli/test/fixture";
import { GitHub, type GitHubDependencies, GitHubOutage, memoryResponseCache } from "@kixel-ai/quest-github/client";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import {
	ACTIVE_MAX_DELAY,
	ACTIVE_MIN_DELAY,
	activePollDelay,
	daemonLoop,
	IDLE_DELAY,
	privateRepository,
	type RateLimit,
	recordRateLimit,
} from "../src/land-daemon";
import { queueReporter } from "../src/land-events";
import { type Recovery, readRemoval } from "../src/land-recovery";
import {
	createWatchIteration,
	observeQueue,
	queueAlertDue,
	SETTLE,
	SIGNAL_CACHE_TTL,
	watchPass,
	watchPermissions,
} from "../src/land-watch";
import { clip, failingStepLog, runnerFailure, transientInfraFailure } from "../src/land-watch-flaky";
import { REPOSITORY as FORGE_REPOSITORY, queued, queueSetup, report } from "./land-shared";

const REPOSITORY = { owner: "upstream", repo: "project" };

/** The watcher's alerts kept in `state`, each one a receiver acknowledged, and a wait for the drops' grace. */
function recordAlerts(state: string, github: World) {
	const posted: Alert[] = [];
	let clock = 0;
	const alerts = new Alerts({ url: "https://alerts.example/alerts", token: "secret" }, state, {
		now: () => clock,
		warn: () => {},
		fetch: (async (_input, init) => {
			posted.push(JSON.parse(String(init?.body)));
			return Response.json({ action: "started", threadId: "t" });
		}) as typeof fetch,
		stillDue: (check) => queueAlertDue(new GitHub(deps(github)), check),
	});
	const grace = async () => {
		clock += QUEUE_GRACE;
		alerts.flush();
		await alerts.settled();
	};
	return { alerts, posted, grace };
}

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
	/** Its `mergeQueueEntry.state` while queued (`QUEUED` by default). */
	queueState?: string;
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
	/** Its `updatedAt` timestamp in OPEN, when testing signal caching across passes. */
	updatedAt?: string;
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
	/** The workflow file it ran, as `.github/workflows/<file>`. */
	path?: string;
	run_started_at?: string;
	/** Its artifacts, each zip served from storage, or gone (410) when null. */
	artifacts?: { id: number; name: string; created_at: string; expired?: boolean; zip: Uint8Array | null }[];
	jobs: Job[];
}
interface World {
	runsStatus?: number;
	/** Statuses storage answers artifact downloads with, each once, before it serves them. */
	storage?: number[];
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
			if (url.host === "storage.test") {
				// Storage takes the signed URL alone, never GitHub's token.
				expect(new Headers(init?.headers).has("authorization")).toBe(false);
				const status = world.storage?.shift();
				if (status !== undefined) return new Response("storage", { status });
				const artifact = world.runs.flatMap((run) => run.artifacts ?? []).find((item) => `/${item.id}` === path)!;
				return new Response(artifact.zip);
			}
			const workflowRuns = /^\/repos\/upstream\/project\/actions\/workflows\/([^/]+)\/runs$/.exec(path);
			if (workflowRuns) {
				if (world.runsStatus !== undefined) return new Response("unavailable", { status: world.runsStatus });
				expect(url.searchParams.get("event")).toBe("push");
				expect(url.searchParams.get("branch")).toBe("main");
				expect(url.searchParams.get("status")).toBe("completed");
				const [from, to] = url.searchParams.get("created")!.split("..");
				const file = `.github/workflows/${decodeURIComponent(workflowRuns[1]!)}`;
				return Response.json({
					workflow_runs: world.runs
						.filter(
							(run) =>
								run.path === file &&
								run.event === "push" &&
								run.head_branch === "main" &&
								run.created_at >= from! &&
								run.created_at <= to!,
						)
						.map(({ jobs: _, artifacts: __, ...run }) => ({ status: "completed", ...run })),
				});
			}
			const runArtifacts = /^\/repos\/upstream\/project\/actions\/runs\/(\d+)\/artifacts$/.exec(path);
			if (runArtifacts) {
				const run = world.runs.find((item) => item.id === Number(runArtifacts[1]))!;
				const name = url.searchParams.get("name");
				return Response.json({
					artifacts: (run.artifacts ?? [])
						.filter((item) => !name || item.name === name)
						.map(({ zip: _, ...item }) => ({ expired: false, ...item })),
				});
			}
			const artifactZip = /^\/repos\/upstream\/project\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
			if (artifactZip) {
				expect(init?.redirect).toBe("manual");
				const artifact = world.runs
					.flatMap((run) => run.artifacts ?? [])
					.find((item) => item.id === Number(artifactZip[1]))!;
				if (artifact.zip === null) return new Response("gone", { status: 410 });
				return new Response(null, {
					status: 302,
					headers: { Location: `https://storage.test/${artifact.id}` },
				});
			}
			const permissionMatch = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(path);
			if (permissionMatch) {
				const login = decodeURIComponent(permissionMatch[1]!);
				return collaboratorPermission(login === "maintainer" ? "admin" : "read");
			}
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
				if (query.includes("query RequiredPostersBatch(")) {
					const entries: Record<string, unknown> = {};
					for (const match of query.matchAll(/\b(c\d+): object\(oid: \$o(\d+)\)/g)) {
						const alias = match[1]!;
						const index = match[2]!;
						const pull = world.pulls.find((item) => item.number === variables[`n${index}`])!;
						const oid = String(variables[`o${index}`]);
						const nodes = (pull.requiredBy?.[oid] ?? []).map((login) => ({
							__typename: "StatusContext",
							isRequired: true,
							creator: login.endsWith("[bot]")
								? { __typename: "Bot", login: login.slice(0, -5) }
								: { __typename: "User", login },
						}));
						entries[alias] = {
							statusCheckRollup: {
								contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
							},
						};
					}
					return Response.json({ data: { repository: entries } });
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
					if (mutation === "disablePullRequestAutoMerge" && pull.armed === undefined && pull.queued === undefined)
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
									nodes: world.pulls
										.filter((pull) => pull.state !== "MERGED")
										.map((pull) => ({
											id: `PR_${pull.number}`,
											number: pull.number,
											url: `https://github.com/upstream/project/pull/${pull.number}`,
											title: `PR ${pull.number}`,
											body: pull.body ?? "",
											...(pull.updatedAt ? { updatedAt: pull.updatedAt } : {}),
											headRefOid: headOf(world, pull),
											headRefName: branchOf(pull),
											maintainerCanModify: false,
											headRepository: { nameWithOwner: pull.fork ?? "upstream/project" },
											mergeStateStatus: pull.mergeState ?? "CLEAN",
											reviewDecision: pull.reviewDecision ?? null,
											mergeQueueEntry: pull.queued
												? {
														id: `MQE_${pull.number}`,
														state: pull.queueState ?? "QUEUED",
														enqueuedAt: pull.queued,
													}
												: null,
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
			if (path === "/repos/upstream/project/actions/workflows/1") return Response.json({ name: "Nightly" });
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
				const changed = world.origin ? git(world.origin, "diff", "--name-only", "--no-renames", from, head!) : "";
				const files = changed
					.split("\n")
					.filter(Boolean)
					.map((filename) => ({ filename }));
				return Response.json({ merge_base_commit: { sha: from }, files });
			}
			const pullPath = /^\/repos\/upstream\/project\/pulls\/(\d+)$/.exec(path);
			if (pullPath) {
				const pull = world.pulls.find((item) => item.number === Number(pullPath[1]));
				if (pull === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
				if (init?.method === "PATCH") {
					const patch = JSON.parse(String(init.body));
					if (patch.body !== undefined) pull.body = patch.body;
					if (patch.state !== undefined) pull.state = patch.state.toUpperCase();
				}
				return Response.json({
					number: pull.number,
					state: (pull.state ?? "OPEN") === "OPEN" ? "open" : "closed",
					merged: pull.state === "MERGED",
					merge_commit_sha: pull.state === "MERGED" ? GROUP : null,
					base: { ref: pull.base ?? "main", repo: { id: 1, default_branch: "main" } },
					head: {
						ref: branchOf(pull),
						sha: headOf(world, pull),
						repo: { id: pull.fork === undefined ? 1 : 2, full_name: pull.fork ?? "upstream/project" },
					},
					body: pull.body ?? "",
					user: { login: pull.author?.login ?? "maintainer", type: pull.author?.bot ? "Bot" : "User" },
					author_association: pull.author?.association ?? "OWNER",
				});
			}
			const comments = /^\/repos\/upstream\/project\/issues\/(\d+)\/comments$/.exec(path);
			if (comments) {
				const number = Number(comments[1]);
				world.comments[number] ??= [];
				const list = world.comments[number]!;
				if (init?.method === "POST") {
					const comment = { user: { login: `${APP}[bot]` }, body: JSON.parse(String(init.body)).body };
					const refused = world.refuse?.findIndex((text) => `#${comments[1]} ${comment.body}`.includes(text)) ?? -1;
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

test("a failed merge_group build is commented with its failing job's log and recorded for recovery", async () => {
	const state = tempDir();
	// The watcher put HEAD back in the queue in an earlier round of the maintainer's pick.
	writeFileSync(
		join(state, "retry-5.json"),
		JSON.stringify({
			pick: at(1),
			heads: [HEAD],
			retried: true,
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
	expect(comment.body).toContain(`<!-- quest-land: ${at(1)} removed R1 -->`);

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
			removals: [{ id: "R1", createdAt: at(2), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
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
	const run = failedRun(6, at(3));
	run.jobs.at(-1)!.log = [...stepLog("just test", "FAIL queue.test.ts", EXIT), ...LONG_TELEMETRY].join("\n");
	const github = world(
		[
			{
				number: 6,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[run],
	);
	github.unlisted = [6];
	github.now = Date.parse(at(6));
	// Not handled yet: no comment, no record, and the next pass reads it again.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[6]).toBeUndefined();
	expect(readRemoval(state, 6)).toBeUndefined();
	github.now = Date.parse(at(14));
	const { alerts, posted, grace } = recordAlerts(state, github);
	const context: Recovery = { root: state, read: readRemote, token: async () => "token", alerts };
	// The context's repository-less root fails the later quest scans alone.
	expect((await watchPass(REPOSITORY, { state }, deps(github), context))[0]).toBe("removed 6 failed_checks unknown");
	// No repair is tried, so it alerts from this pass.
	expect(posted).toEqual([]);
	await grace();
	expect(posted.map(({ key, event }) => [key, event])).toEqual([["queue:upstream/project:6", "failed_checks"]]);
	expect(posted[0]!.body).toContain("FAIL queue.test.ts");
	expect(posted[0]!.body).not.toContain("uploaded");
	expect(github.comments[6][0].body).toContain("cannot tell which head entered the queue");
	expect(readRemoval(state, 6)!.failure).toBeUndefined();
});

test.each<[string, Partial<Pull>, boolean]>([
	["left alone", {}, true],
	["still showing the request from before its drop", { armed: at(4) }, true],
	["at the watcher's repair", { head: PUSHED }, true],
	["merged", { state: "MERGED" }, false],
	["closed", { state: "CLOSED" }, false],
	["pushed", { head: BASE }, false],
	["queued again", { queued: at(6) }, false],
	["armed again", { armed: at(6) }, false],
	["held", { labels: ["quest:active"] }, false],
	["waiting on an unsettled decision", { body: "## Decisions\n\n- AFK (unsure): kept it.\n" }, false],
])("a dropped pull request %s", async (_name, change, due) => {
	const github = world([{ number: 6, head: HEAD, enqueues: [], removals: [], ...change }]);
	const check = { id: "PR_6", head: HEAD, repairHead: PUSHED, since: at(5) };
	expect(await queueAlertDue(new GitHub(deps(github)), check)).toBe(due);
});

test("a GitHub queue drop posts again with its failing jobs once a later pass reads them", async () => {
	const state = tempDir();
	const run = failedRun(6, at(3));
	const job = run.jobs.find(({ name }) => name === "test")!;
	job.name = "t".repeat(300);
	job.log = "quest: test:packages/land failed\nquest: tsc failed\n";
	const github = world(
		[
			{
				number: 6,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[run],
	);
	const events: QueueEvent[] = [];
	let settleFirst!: (response: Response) => void;
	const first = new Promise<Response>((resolve) => {
		settleFirst = resolve;
	});
	const report = queueReporter(
		"upstream/project",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => github.now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const [event] = parseQueue(JSON.parse(String(init?.body))).events;
				if (event?.state !== "dropped") return Response.json({});
				events.push(event);
				return events.length === 1 ? first : Response.json({});
			}) as typeof fetch,
		},
	)!;
	const settled = () => new Promise((resolve) => setImmediate(resolve));
	const observe = observeQueue(report, () => {});
	const entry = { state: "AWAITING_CHECKS", enqueuedAt: at(1) };
	observe([{ id: "PR_6", number: 6, headRefOid: HEAD, mergeQueueEntry: entry }], new GitHub(deps(github)));
	// The first pass reports the drop, but cannot tell its head, so only a later one reads its jobs.
	github.unlisted = [6];
	github.now = Date.parse(at(6));
	expect(await watchPass(REPOSITORY, { state }, deps(github), undefined, observe)).toEqual([]);
	github.unlisted = [];
	github.now = Date.parse(at(7));
	expect(await watchPass(REPOSITORY, { state }, deps(github), undefined, observe)).toEqual([
		"removed 6 failed_checks fix",
	]);
	await settled();
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ number: 6, candidate: HEAD, reason: "failed_checks" });
	expect(events[0]).not.toHaveProperty("failures");
	// The store keeps the newest row for a key, so the second post waits for the first and repeats its key.
	settleFirst(Response.json({}));
	await settled();
	expect(events.slice(1)).toEqual([
		{
			...events[0]!,
			failures: [{ workflow: "Check", job: "t".repeat(200), step: "just test", units: ["test:packages/land", "tsc"] }],
		},
	]);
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
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([`enqueued 20 ${HEAD}`, `enqueued 25 ${HEAD}`]);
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
	const { alerts, posted, grace } = recordAlerts(state, github);
	const context: Recovery = { root: state, read: readRemote, token: async () => "token", alerts };
	// The context's repository-less root fails the later quest scans alone.
	expect((await watchPass(REPOSITORY, { state }, deps(github), context)).slice(0, 2)).toEqual([
		`dequeued 30 ${HEAD} 1 signals`,
		`disarmed 31 ${HEAD} 1 signals`,
	]);
	await grace();
	expect(posted.map(({ key, event }) => [key, event])).toEqual([
		["queue:upstream/project:30", "unanswered_signal"],
		["queue:upstream/project:31", "unanswered_signal"],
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

test("a writer's PR GitHub's queue merged closes what it supersedes, across a restart and once", async () => {
	const state = tempDir();
	const plain = { head: HEAD, enqueues: [], removals: [] };
	const github = world([
		{ ...plain, number: 40, body: "Supersedes: #41\nSupersedes: #999", queued: at(2) },
		{ ...plain, number: 41, fork: "friend/project", author: { login: "friend", association: "NONE" } },
		{
			...plain,
			number: 42,
			body: "Supersedes: #43",
			queued: at(2),
			fork: "friend/project",
			author: { login: "friend", association: "NONE" },
		},
		// A description nested too deeply to parse must not fail the pass.
		{ ...plain, number: 43, body: ">".repeat(65_000) },
		{ ...plain, number: 44, body: "Supersedes: #43" },
	]);
	const context: Recovery = { root: state, read: readRemote, token: async () => "token" };
	// The context's repository-less root fails the later quest scans alone.
	const pass = async () =>
		(await watchPass(REPOSITORY, { state }, deps(github), context)).filter((line) => /ersede/.test(line));
	expect(await pass()).toEqual([]);
	expect(github.comments).toEqual({});

	for (const pull of github.pulls) if (pull.queued) Object.assign(pull, { state: "MERGED", queued: undefined });
	expect(await pass()).toEqual([
		"superseded 41 by 40",
		"skipped superseded 999: not a pull request",
		"ignored Supersedes of 42: friend cannot push",
	]);
	expect(github.pulls.map(({ number, state }) => [number, state ?? "OPEN"])).toEqual([
		[40, "MERGED"],
		[41, "CLOSED"],
		[42, "MERGED"],
		[43, "OPEN"],
		[44, "OPEN"],
	]);
	expect(github.comments[41]).toHaveLength(1);
	expect(github.comments[41]![0]!.body).toContain(
		`Superseded by https://github.com/upstream/project/pull/40, which landed on main as [${GROUP.slice(0, 7)}](https://github.com/upstream/project/commit/${GROUP}). Thanks to @friend`,
	);

	// A crash before the pass forgot the PR repeats the cleanup without a second comment.
	const path = join(state, "watch.json");
	const progress = JSON.parse(readFileSync(path, "utf8"));
	expect(progress.superseding).toEqual([44]);
	writeFileSync(path, JSON.stringify({ ...progress, superseding: [44, 40] }));
	github.pulls.find(({ number }) => number === 41)!.state = "OPEN";
	expect(await pass()).toEqual(["superseded 41 by 40", "skipped superseded 999: not a pull request"]);
	expect(github.comments[41]).toHaveLength(1);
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

test("the watcher's tokens ask for writes and pushes for workflows only when they carry one", () => {
	expect(watchPermissions()).toEqual({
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
	// A job that reached a workflow step is a build failure, even after the hook warned or the runner hit a full disk.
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
				job(`${healthyHook}\n##[group]Checking docker version\n##[command]/usr/bin/docker pull ghcr.io/x/y\n${error}`),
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
	// A job that reached a workflow step is still a build failure, completed hook or not.
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n##[group]Run just test\nFAIL\n${completed}`)])).toBeUndefined();
});

/** One step's log: its header, then `output`. */
const stepLog = (script: string, ...output: string[]) => [
	`##[group]Run ${script}`,
	script,
	"shell: bash",
	"##[endgroup]",
	...output,
];
const EXIT = "##[error]Process completed with exit code 1.";
const TELEMETRY = stepLog("upload-timings", "uploaded 3 files");
/** An `always()` step that alone overflows an alert's body. */
const LONG_TELEMETRY = stepLog("upload-timings", ...Array(2_000).fill("uploaded a file"));
const CLEANUP = ["Post job cleanup.", "Cleaning up orphan processes"];

test("a failing step's log leaves out the steps around it", () => {
	const failing = stepLog("just test", "FAIL queue.test.ts", EXIT);
	const slice = (lines: string[], failures = 1) => failingStepLog({ failures, log: lines.join("\n") });
	const only = { log: failing.join("\n"), found: true };
	expect(slice([...stepLog("setup", "ok"), ...failing, ...TELEMETRY, ...CLEANUP])).toEqual(only);
	// An error annotation a passing step printed does not end it.
	expect(slice([...stepLog("lint", "##[error]annotated", "ok"), ...failing, "", ...TELEMETRY])).toEqual(only);
	// As the job's last step, its log ends where the runner's cleanup or completed hook starts.
	expect(slice([...failing, ...CLEANUP, "##[error]cleanup failed"])).toEqual(only);
	expect(
		slice([
			...failing,
			"A job completed hook has been configured by the self-hosted runner administrator",
			...stepLog("'/hooks/completed.sh'", "[WARN ] cleanup skipped"),
		]),
	).toEqual(only);
	// An action's error may span lines, of which only the first is marked.
	const action = stepLog("some/action@v1", "##[error]Unhandled error:", "  at main");
	const whole = { log: action.join("\n"), found: true };
	expect(slice([...action, ...TELEMETRY])).toEqual(whole);
	expect(slice([...action, ...stepLog("upload", EXIT)], 2)).toEqual(whole);
	// A cleanup step that failed in its wake is left out too.
	expect(slice([...failing, ...stepLog("upload", EXIT), ...CLEANUP], 2)).toEqual(only);
});

test("a log that does not show which step failed ends at its last error, or is kept whole", () => {
	// Two steps erred and one failed, so the other was a `continue-on-error` step.
	const both = [...stepLog("lint", EXIT), ...stepLog("just test", EXIT)];
	expect(failingStepLog({ failures: 1, log: [...both, ...TELEMETRY].join("\n") })).toEqual({
		log: both.join("\n"),
		found: false,
	});
	expect(failingStepLog({ log: `FAIL queue.test.ts\n${EXIT}\ntrailing` }).log).toBe(
		`FAIL queue.test.ts\n${EXIT}\ntrailing`,
	);
	expect(failingStepLog({ log: "running\nFAIL queue.test.ts\n" })).toEqual({
		log: "running\nFAIL queue.test.ts\n",
		found: false,
	});
});

const CACHE = "https://cache.test/private/752c2s8wcx7wib2nw610lkv7ysk416f4.narinfo";
const NIX_503 = `error: unable to download '${CACHE}': HTTP error 503`;
const infraJob = (lines: string[], conclusion = "failure") => ({
	workflow: "Check",
	name: "test",
	url: "https://ci.test/job",
	conclusion,
	step: "Check",
	log: lines.join("\n"),
});

test.each([
	"QUEST_TRANSIENT_INFRA: the device farm is offline",
	NIX_503,
	`       error: unable to download '${CACHE}': HTTP error 401`,
	`\x1b[31;1merror:\x1b[0m unable to download '${CACHE}': Could not resolve hostname (6) Could not resolve host: cache.test`,
	"error: unable to download 'https://cache.test/nar/0abc.nar.zst': HTTP error 502",
	"error: cannot open connection to remote store 'daemon': error: read of 32768 bytes: Connection reset by peer",
	"error: Nix daemon disconnected unexpectedly (maybe it crashed?)",
	"mbx[error]: HTTP status server error (502 Bad Gateway) for url (http://127.0.0.1:8339/v1/blobs)",
	"mkdir: cannot create directory '/runner/_work/_temp/home': File exists",
])("a job failing on %s is a transient infrastructure failure", (line) => {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI color codes
	const reason = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
	expect(transientInfraFailure([infraJob([...stepLog("just check", line, EXIT), ...TELEMETRY])])).toBe(
		`Check / test: ${reason}`,
	);
});

test.each([
	["a request Nix retried", [`warning: unable to download '${CACHE}': HTTP error 503; retrying in 300 ms`]],
	["a path the cache lacks", [`error: unable to download '${CACHE}': HTTP error 404`]],
	["a source that is not a cache's", ["error: unable to download 'https://example.com/x.tar.gz': HTTP error 503"]],
	["an upload mbx did without", ["[WARN ] upload failed: HTTP status server error (502 Bad Gateway) for url (x)"]],
	["a directory of the code's own", ["mkdir: cannot create directory 'dist': File exists"]],
	["a test about an outage", ["(fail) HTTP error 503", "expected: error: Connection reset by peer", `+ ${NIX_503}`]],
	["a marker without a reason", ["QUEST_TRANSIENT_INFRA:"]],
	["a marker inside a line", ["echo QUEST_TRANSIENT_INFRA: x"]],
])("a job failing on %s is not a transient infrastructure failure", (_, output) => {
	expect(transientInfraFailure([infraJob(stepLog("just check", ...output, EXIT))])).toBeUndefined();
});

test("a transient infrastructure failure must be the failing step's, and every failed job's and unit's", () => {
	const infra = infraJob(stepLog("just check", NIX_503, EXIT));
	const code = infraJob(stepLog("just test", "FAIL queue.test.ts", EXIT));
	expect(transientInfraFailure([infra, infra])).toBeDefined();
	expect(transientInfraFailure([infra, code])).toBeUndefined();
	expect(transientInfraFailure([])).toBeUndefined();
	// Another step's outage, a hung job's, and one the log ties to no step.
	expect(transientInfraFailure([infraJob([...stepLog("warm", NIX_503), ...code.log.split("\n")])])).toBeUndefined();
	expect(transientInfraFailure([infraJob(infra.log.split("\n"), "timed_out")])).toBeUndefined();
	expect(transientInfraFailure([infraJob([NIX_503])])).toBeUndefined();
	// The script a step's header echoes prints nothing.
	expect(
		transientInfraFailure([
			infraJob(["##[group]Run cat <<EOF", "QUEST_TRANSIENT_INFRA: outage", "##[endgroup]", "FAIL queue.test.ts", EXIT]),
		]),
	).toBeUndefined();
	// A unit that failed on its own beside one the cache failed.
	const units = (...output: string[]) => transientInfraFailure([infraJob(stepLog("quest test", ...output, EXIT))]);
	const image = [`nix-image | ${NIX_503}`, "quest: nix-image failed in 8.5s: exit 1"];
	expect(units(...image)).toBe(`Check / test: ${NIX_503}`);
	const app = ["app | (fail) renders", "quest: app failed in 2.0s: exit 1"];
	expect(units(...image, ...app)).toBeUndefined();
	// The marker vouches for the unit that prints it, or for the whole step when the step does.
	const marker = "QUEST_TRANSIENT_INFRA: outage";
	expect(units(`nix-image | ${marker}`, image[1]!)).toBe(`Check / test: ${marker}`);
	expect(units(`nix-image | ${marker}`, image[1]!, ...app)).toBeUndefined();
	expect(units(...image, ...app, marker)).toBe(`Check / test: ${marker}`);
});

test("failing jobs that do not fit the comment are counted instead", () => {
	expect(jobsSection(["a".repeat(50), "b".repeat(50)], 1000)).toBe("a".repeat(50) + "b".repeat(50));
	const cut = jobsSection(["a".repeat(500), "b".repeat(500), "c"], 800);
	expect(cut).toBe(`${"a".repeat(500)}\n\n2 more failing jobs do not fit in this comment.`);
	expect(cut.length).toBeLessThanOrEqual(800);
});

const bin = fileURLToPath(new URL("../../cli/src/bin.ts", import.meta.url));
const bunfig = fileURLToPath(new URL("../../../bunfig.toml", import.meta.url));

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
		work,
		hub,
		origin,
		main,
		/** Open PR `number` on main as it is now. Returns its head. */
		pull(number: number, files: Record<string, string | null>): string {
			// The base may have moved on in the origin alone.
			git(work, "fetch", "--quiet", origin, "refs/heads/main");
			git(work, "checkout", "--quiet", "-B", `branch-${number}`, main());
			const head = commit(files, `PR ${number}`);
			git(work, "push", "--quiet", origin, `${head}:refs/heads/branch-${number}`, `${head}:refs/pull/${number}/head`);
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

describe("adaptive active-build polling", () => {
	test("GitHub merge-queue watcher keeps idle cadence, bypasses cache for front PRs, and caches deep queued PRs", async () => {
		const state = tempDir();
		const activeFront: Pull = {
			number: 1,
			head: HEAD,
			updatedAt: at(0),
			removals: [],
			enqueues: [],
			queued: at(0),
			queueState: "AWAITING_CHECKS",
			// Optional bot finding on pass 1: becomes required on pass 2 without bumping PR.updatedAt.
			activity: {
				reviews: {
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: [
						{
							id: "r1",
							url: "https://github.com/upstream/project/pull/1#pullrequestreview-1",
							state: "COMMENTED",
							author: { __typename: "Bot", login: "rabbit" },
							authorAssociation: "NONE",
							body: "[P1] Late required check finding",
							submittedAt: at(0),
							commit: { oid: HEAD },
						},
					],
				},
			},
			requiredBy: { [HEAD]: [] },
		};
		const nextInLine: Pull = {
			number: 2,
			head: HEAD,
			updatedAt: at(1),
			removals: [],
			enqueues: [],
			queued: at(1),
			queueState: "QUEUED",
		};
		const deepQueued: Pull = {
			number: 3,
			head: HEAD,
			updatedAt: at(2),
			removals: [],
			enqueues: [],
			queued: at(2),
			queueState: "QUEUED",
		};
		const github = world([activeFront, nextInLine, deepQueued]);
		let rules: Record<string, unknown>[] = [{ type: "merge_queue" }];
		const queries: string[] = [];
		const baseDeps = deps(github);
		const tracked: GitHubDependencies = {
			...baseDeps,
			fetch: (async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname.includes("/rules/branches/")) return Response.json(rules);
				if (url.pathname === "/graphql") {
					queries.push(String(JSON.parse(String(init?.body)).query));
				}
				return baseDeps.fetch(input, init);
			}) as typeof fetch,
		};
		const iteration = createWatchIteration({
			repository: REPOSITORY,
			base: "main",
			state,
			probe: tracked,
			deps: tracked,
			ownDeps: tracked,
			queue: {
				root: privateRepository(state),
				state,
				method: "squash",
				batch: 1,
				timeout: 60,
				token: async () => "fake",
				read: async () => "",
			},
			warn: () => {},
		});

		const count = (fragment: string) => queries.filter((q) => q.includes(fragment)).length;

		// Pass 1: reads viewer once and reads activity for all 3 PRs; returns idle cadence.
		expect(await iteration()).toBe("idle");
		expect(count("viewer")).toBe(1);
		expect(count("pullRequest(number: 1)")).toBe(1);
		expect(count("pullRequest(number: 2)")).toBe(1);
		expect(count("pullRequest(number: 3)")).toBe(1);
		expect(github.mutations).toEqual([]);

		// Pass 2 (steady state, no comments posted): viewer is cached (1 query total), front PRs (#1, #2) are
		// always re-read, and deep #3 stays cached.
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("viewer")).toBe(1);
		expect(count("pullRequest(number: 1)")).toBe(2);
		expect(count("pullRequest(number: 2)")).toBe(2);
		expect(count("pullRequest(number: 3)")).toBe(1);

		// Pass 3: rabbit posts its required check on #1 without bumping #1's updatedAt.
		// Front PR #1 bypasses cache and catches it immediately; deep #3 stays cached.
		activeFront.requiredBy = { [HEAD]: ["rabbit[bot]"] };
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 1)")).toBe(3);
		expect(count("pullRequest(number: 2)")).toBe(3);
		expect(count("pullRequest(number: 3)")).toBe(1);
		expect(github.mutations).toContain("dequeuePullRequest 1");

		// Pass 4 (rules change): invalidates deep #3's cached clean entry and re-reads it.
		rules = [{ type: "merge_queue" }, { type: "required_status_checks" }];
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(2);

		// Pass 5 (past SIGNAL_CACHE_TTL): revalidates deep #3 even without updatedAt or rule changes.
		github.now += SIGNAL_CACHE_TTL + 1000;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(3);

		// Pass 6 (deep #3 updatedAt advances with a maintainer decision): immediately re-reads and dequeues #3.
		deepQueued.updatedAt = at(20);
		deepQueued.activity = {
			comments: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						author: { __typename: "User", login: "maintainer" },
						authorAssociation: "OWNER",
						body: "Maintainer decision: hold this PR.",
						createdAt: at(20),
						url: "https://github.com/upstream/project/pull/3#issuecomment-1",
					},
				],
			},
		};
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(4);
		expect(github.mutations).toContain("dequeuePullRequest 3");
	});

	test("own-queue daemonLoop polls active builds every 5s with conditional 304s, wakes immediately on check completion, and respects rate-limit and error backoff", async () => {
		const { forge, queue } = queueSetup();
		forge.pull("Fast land", { "fast.txt": "ok\n" });
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const delays: number[] = [];
		const warnings: string[] = [];
		const limits = new Map<string, RateLimit>();
		const requests: { method: string; path: string; status: number; ifNoneMatch: string | null }[] = [];
		const baseDeps = await forge.deps(watchPermissions(true).api);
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
					forge.repo.commitRuns ??= {};
					forge.repo.commitRuns[sha] = [];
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
		// GitHub marks the moved branch's PR merged as the base push lands it, so the landing needs no settling pause.
		expect(delays).toEqual([ACTIVE_MIN_DELAY, ACTIVE_MAX_DELAY, ACTIVE_MIN_DELAY, IDLE_DELAY, 1000]);
	});

	test("own-queue daemon runs a safety-net full pass after 60s even when check state has not changed, and never skips an immediate post-land pass", async () => {
		const { forge, queue } = queueSetup();
		forge.pull("First", { "first.txt": "1\n" });
		forge.pull("Second", { "second.txt": "2\n" });
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const baseDeps = await forge.deps(watchPermissions(true).api);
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
		const iteration = createWatchIteration({
			repository: FORGE_REPOSITORY,
			base: "main",
			state: queue.state,
			probe: trackedDeps,
			deps: trackedDeps,
			ownDeps: trackedDeps,
			queue,
			warn: () => {},
		});

		expect(await iteration()).toBe("active");
		forge.settle();
		const sha1 = queued(forge)!;
		forge.repo.commitRuns ??= {};
		forge.repo.commitRuns[sha1] = [];
		const afterFirstFull = graphqlCount;

		// At +5s: lightweight REST probe only, zero GraphQL calls.
		clock += 5_000;
		expect(await iteration()).toBe("active");
		expect(graphqlCount).toBe(afterFirstFull);

		// At +60s: safety-net full pass runs even though checks are unchanged.
		clock += 55_000;
		expect(await iteration()).toBe("active");
		expect(graphqlCount).toBeGreaterThan(afterFirstFull);

		clock += 5_000;
		report(forge, "SUCCESS");
		expect(await iteration()).toBe("immediate");
		forge.settle();

		// Immediate follow-up pass at +0ms must run a full pass (starting PR 2).
		expect(await iteration()).toBe("active");
		forge.settle();
		expect(queued(forge)).toBeTruthy();
	});
});
describe("the watcher's recovery", () => {
	beforeEach(() => {
		// The merge driver runs `quest resolve` from PATH, as on the host.
		const tools = tempDir();
		writeFileSync(join(tools, "quest"), `#!/bin/sh\nexec bun --config='${bunfig}' '${bin}' "$@"\n`);
		chmodSync(join(tools, "quest"), 0o755);
		stubEnv("PATH", `${tools}:${process.env.PATH}`);
	});

	function setup() {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const context: Recovery = { root, token: async () => "token", read: readRemote };
		return { repo, state, context };
	}
	/** An enqueued PR the queue removed at `head`. */
	function dropped(number: number, head: string, reason = "checks_timed_out"): Pull {
		return {
			number,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: `R${number}`, createdAt: at(5), actor: "github-merge-queue", before: head, reason }],
		};
	}

	test("a quest-file conflict is merged with the quest driver, and a code conflict is handed back", async () => {
		const { repo, state, context } = setup();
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
		// Its checks run again on the merge: auto-merge waits for them.
		const conflict = (number: number, head: string): Pull => ({
			...dropped(number, head, "merge_conflict"),
			mergeState: "BLOCKED",
		});
		const github = {
			...world(
				[conflict(3, quests), conflict(4, code), dropped(6, failing, "failed_checks")],
				[failedRun(6, at(3), built)],
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(7));

		const out = await watchPass(REPOSITORY, { state }, deps(github), context);
		const merged = git(repo.origin, "rev-parse", "refs/heads/branch-3");
		expect(git(repo.origin, "show", `${merged}:quest/m0/launch.md`)).toBe(LAUNCH(["a", "b", "c"]).trim());
		expect(git(repo.origin, "rev-parse", `${merged}^1`, `${merged}^2`).split("\n")).toEqual([quests, base]);
		expect(out).toContain(`requeued 3 ${merged}`);
		expect(out).toContain("handback 4");
		expect(out).toContain("handback 6");
		expect(EJECTED.exec(github.comments[4].at(-1)!.body)?.[1]).toBe("merge_conflict");
		expect(EJECTED.exec(github.comments[6].at(-1)!.body)?.[1]).toBe("failed_checks");
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-4")).toBe(code);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
	});
	for (const kind of ["quest", "epic with a new child", "quest before a failed build"] as const) {
		const success = kind === "quest";
		test(`a relinked ${kind} the base deleted is ${success ? "requeued deleted" : "handed back"}`, async () => {
			const { repo, state, context } = setup();
			const path = kind.startsWith("epic") ? "quest/m0/group/README.md" : "quest/m0/gone.md";
			const text = `${kind.startsWith("epic") ? "# Group" : "# [S] Gone"}\n\n## Goal\n\nGone.\n`;
			const generates = kind === "quest before a failed build";
			repo.advance({
				[path]: text,
				"flake.nix": CACHED_FLAKE,
				...(generates ? GENERATED : {}),
			});
			if (generates) {
				context.generator = join(state, "generator");
				writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			}
			const head = repo.pull(5, {
				[path]: `${text}\n## Related\n\n- [A](/quest/m0/a.md) - a\n`,
				...(kind.startsWith("epic") ? { "quest/m0/group/new.md": "# [S] New\n\n## Goal\n\nNew.\n" } : {}),
				// The generate pass settles the same merge, whose finding only checking it sees.
				...(generates ? { lock: "2\n", "quest/m0/b.md": "# [S] B\n\nNo goal.\n" } : {}),
			});
			const built = repo.advance({ [path]: null });
			const github = {
				...world(
					[dropped(5, head, generates ? "failed_checks" : "merge_conflict")],
					generates ? [failedRun(5, at(3), built)] : [],
				),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));
			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			const merged = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			expect(context.running).toBeUndefined();
			if (success) {
				expect(out).toContain(`requeued 5 ${merged}`);
				expect(git(repo.origin, "rev-parse", `${merged}^1`, `${merged}^2`).split("\n")).toEqual([head, built]);
				expect(git(repo.origin, "ls-tree", "-r", "--name-only", merged, "--", path)).toBe("");
			} else {
				expect(out).toContain("handback 5");
				expect(merged).toBe(head);
				expect(github.comments[5].at(-1)!.body).toContain("still leaves quest check findings");
			}
		});
	}
	for (const dangling of ["finished", "mistyped", "both"] as const) {
		test(`a failed build's dangling link to a ${dangling} quest ${dangling === "finished" ? "is dropped by merging its base, without a model" : "is handed back"}`, async () => {
			const { repo, state, context } = setup();
			const target = dangling === "mistyped" ? "nope" : "a";
			const head = repo.pull(5, {
				"quest/m0/b.md": `# [S] B\n\n### Goal\n\nB, after [A](/quest/m0/${target}.md)${dangling === "both" ? " and [N](/quest/m0/nope.md)" : ""}.\n`,
			});
			const built = repo.advance({
				"quest/m0/a.md": null,
				"quest/m0/launch.md": "# [S] Launch\n\n## Goal\n\nLaunch.\n",
			});
			const run = failedRun(5, at(3), built);
			run.jobs[3].log = `2026-11-01T12:03:00.1234567Z quest check\n2026-11-01T12:04:00.1234567Z quest/m0/b.md:5: link does not resolve: /quest/m0/${target}.md\n`;
			const github = {
				...world([dropped(5, head, "failed_checks")], [run]),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));

			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			const merged = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (dangling === "finished") {
				expect(out).toContain(`requeued 5 ${merged}`);
				expect(git(repo.origin, "show", `${merged}:quest/m0/b.md`)).toBe("# [S] B\n\n## Goal\n\nB, after A.");
			} else {
				expect(out).toContain("handback 5");
				expect(merged).toBe(head);
			}
		});
	}
	for (const kind of [
		"by default",
		"broken symlink target",
		"missing symlink target",
		"existing unsized",
		"opted out",
		"with another failure",
		"with an unrelated finding",
		"with an unrelated finding and [land.generated]",
		"with a quest.toml problem",
	] as const) {
		// The requeued case also holds a finding the base already had, and a symlinked quest that resolves.
		const success = kind === "by default";
		test(`a failed build's emptied grouping epic (${kind}) is ${success ? "requeued" : "handed back"}`, async () => {
			const { repo, state, context } = setup();
			const group = "# Group\n\n## Goal\n\nGroup.\n\n## Plan\n\nShared decisions.\n";
			const optOut = "[land]\nprune_empty_epics = false\n";
			const generates = kind === "with an unrelated finding and [land.generated]";
			repo.advance({
				"flake.nix": CACHED_FLAKE,
				...(success ? { "quest/m0/a.md": "# [S] A\n\nNo goal.\n" } : {}),
				...(kind === "existing unsized" ? { "quest/m0/a.md": "# A\n\n## Goal\n\nA.\n" } : {}),

				...(kind === "opted out" ? { "quest.toml": optOut } : {}),
				...(generates
					? {
							"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash"]\n',
							lock: "1\n",
							"nix/hash": "1\n",
						}
					: {}),
				"quest/m0/group/README.md": group,
				"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
				"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
			});
			if (generates) {
				context.generator = join(state, "generator");
				writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			}
			// The PR finishes y, and opts back in itself, which counts for nothing.
			if (success || kind.endsWith("symlink target"))
				symlinkSync(
					kind === "missing symlink target" ? "../../missing.md" : "../../notes.md",
					join(repo.work, "quest/m0/b.md"),
				);
			const head = repo.pull(5, {
				"quest/m0/group/y.md": null,
				...(kind === "opted out" ? { "quest.toml": null } : {}),
				...(kind === "with another failure" ? { "quest/m0/b.md": "# B\n\n## Goal\n\nUnsized.\n" } : {}),
				// Neither dangling nor unsized, so only validating the whole repaired tree sees it.
				...(kind.startsWith("with an unrelated finding") ? { "quest/m0/b.md": "# [S] B\n\nNo goal.\n" } : {}),
				// The generator would rewrite `nix/hash`, publishing the still-invalid merge.
				...(generates ? { lock: "2\n" } : {}),
				// `quest check` rejects the merged quest.toml, though every quest passes.
				...(kind === "with a quest.toml problem" ? { "quest.toml": "[land]\nunknown = 1\n" } : {}),
			});
			// The base finished x meanwhile, so the merge leaves the group README with no child.
			const built = repo.advance({
				"quest/m0/group/x.md": null,
				"notes.md": kind === "broken symlink target" ? "# Notes" : "# [S] Notes\n\n## Goal\n\nNotes.\n",
			});
			const run = failedRun(5, at(3), built);
			run.jobs[3].log = `2026-11-01T12:03:00.1234567Z quest check\n2026-11-01T12:04:00.1234567Z quest/m0/group/README.md: quest title must be '# [XS|S|M|L|XL] Title'\n`;
			const github = {
				...world([dropped(5, head, "failed_checks")], [run]),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));

			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			const merged = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (success) {
				expect(out).toContain(`requeued 5 ${merged}`);
				expect(git(repo.origin, "rev-parse", `${merged}^1`, `${merged}^2`).split("\n")).toEqual([head, built]);
				expect(git(repo.origin, "ls-tree", "-r", "--name-only", merged, "--", "quest/m0").split("\n")).toEqual([
					"quest/m0/README.md",
					"quest/m0/a.md",
					"quest/m0/b.md",
					"quest/m0/launch.md",
				]);
			} else {
				expect(out).toContain("handback 5");
				expect(merged).toBe(head);
				// No generate pass starts on a merge that failed validation.
				expect(context.running).toBeUndefined();
			}
			// A handed-back or requeued pick is never pushed again.
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
			expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(merged);
		});
	}
	test.each(["failure", "startup_failure", "cancelled", "in_progress"])(
		"expired checks cannot hide a %s job",
		async (conclusion) => {
			const { repo, state, context } = setup();
			const head = repo.pull(5, { feature: "new" });
			const run = failedRun(5, at(3), repo.main());
			if (conclusion === "in_progress") Object.assign(run.jobs[3], { status: conclusion, conclusion: null });
			else run.jobs[3].conclusion = conclusion;
			const github = { ...world([dropped(5, head)], [run]), origin: repo.origin, now: Date.parse(at(6)) };
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("handback 5");
			expect(github.mutations).toEqual([]);
		},
	);

	function waitingRun(number: number, base: string): Run {
		const run = failedRun(number, at(3), base);
		run.id = number;
		run.jobs = [{ id: number, name: "test", status: "queued", conclusion: null, log: "" }];
		return run;
	}

	test("expired checks without job evidence hand back the pick", async () => {
		const { repo, state, context } = setup();
		const head = repo.pull(5, { feature: "new" });
		const github = {
			...world([dropped(5, head)]),
			origin: repo.origin,
			now: Date.parse(at(6)),
		};
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("handback 5");
		expect(github.mutations).toEqual([]);
	});

	test("expired checks whose job never started retry unchanged once", async () => {
		const { repo, state, context } = setup();
		const head = repo.pull(5, { feature: "new" });
		const github = {
			...world([dropped(5, head)], [waitingRun(5, repo.main())]),
			origin: repo.origin,
			now: Date.parse(at(6)),
		};
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain(`requeued 5 ${head}`);
		expect(github.mutations).toEqual([`enqueuePullRequest 5 ${head}`]);
	});

	test("recovery that keeps failing hands the PR back with its reason", async () => {
		const { repo, state, context } = setup();
		const head = repo.pull(5, { feature: "new" });
		const github = world([dropped(5, head, "failed_checks")]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		const warnings: string[] = [];
		const broken: Recovery = {
			...context,
			read: async () => {
				throw new Error("fetch refused");
			},
		};
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, broken);
		await watch();
		for (let attempt = 2; attempt <= 3; attempt++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(warnings.at(-1)).toMatch(/set aside recovery for PR 5 after attempt 3/);
		// The handback's comment has attempts of its own, starting on the next pass.
		await watch();
		const said = github.comments[5].at(-1)!.body;
		expect(said).toContain("handed back to the author after 3 failed recovery attempts");
		expect(EJECTED.exec(said)?.[1]).toBe("failed_checks");
		expect(github.mutations).toEqual([]);
	});

	test("a GitHub outage longer than the recovery attempts never hands the PR back", async () => {
		const { repo, state, context } = setup();
		const head = repo.pull(5, { feature: "new" });
		const github = world([dropped(5, head, "failed_checks")]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		const warnings: string[] = [];
		const outage = { on: true };
		const flaky: Recovery = {
			...context,
			read: async (root, args) => {
				if (outage.on) throw new GitHubOutage("git fetch failed: The requested URL returned error: 503");
				return context.read(root, args);
			},
		};
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, flaky);
		await watch();
		const said = github.comments[5]!.length;
		for (let minute = 1; minute <= 5; minute++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(warnings.filter((line) => line.includes("will retry recovery for PR 5 after an outage"))).toHaveLength(6);
		expect(readRemoval(state, 5)).toMatchObject({ failed: { attempts: 0 } });
		expect(readRemoval(state, 5)!.taken).toBeUndefined();
		expect(github.comments[5]).toHaveLength(said);
		// Its own failure is judged once GitHub is back.
		outage.on = false;
		github.now += IDLE_DELAY;
		expect(await watch()).toContain("handback 5");
	});

	test.each(["CLEAN", "BLOCKED"])(
		"a cancelled %s retry never requeues when its announcement resumes",
		async (mergeState) => {
			const { repo, state, context } = setup();
			const head = repo.pull(5, { feature: "new" });
			const pull = { ...dropped(5, head), mergeState };
			const github = world([pull], [waitingRun(5, repo.main())]);
			github.origin = repo.origin;
			github.now = Date.parse(at(6));
			github.refuse = ["requeued R5"];
			const watch = () => watchPass(REPOSITORY, { state }, deps(github), { ...context });
			expect(await watch()).toContain(`requeued 5 ${head}`);
			expect(github.mutations).toHaveLength(1);
			expect(github.comments[5]).toHaveLength(1);
			pull.queued = pull.armed = undefined;
			github.now += IDLE_DELAY;
			await watch();
			await watch();
			expect(github.mutations).toHaveLength(1);
			expect(github.comments[5]).toHaveLength(2);
			expect(github.comments[5][1].body).toContain("requeued R5");
		},
	);

	test("repeated publication refusals isolate one PR and leave its neighbors recoverable", async () => {
		const { repo, state, context } = setup();
		const pulls = [5, 6].map((n) => dropped(n, repo.pull(n, { feature: String(n) }), "failed_checks"));
		const github = world(pulls);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		github.refuse = Array(4).fill("handback R5");
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		expect(await watch()).toContain("handback 6");
		expect(github.comments[6].at(-1)!.body).toContain("handback R6");
		await watch();
		expect(github.refuse).toHaveLength(3);
		for (let minute = 1; minute <= 3; minute++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(github.refuse).toHaveLength(1);
		expect(warnings.at(-1)).toMatch(/set aside.*5/);
	});

	test("a refused removal notice cannot block another PR's retry", async () => {
		const { repo, state, context } = setup();
		const github = world(
			[5, 6].map((n) => dropped(n, repo.pull(n, { feature: String(n) }))),
			[5, 6].map((n) => waitingRun(n, repo.main())),
		);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		github.refuse = Array(3).fill("removed R5");
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		expect(await watch()).toContain(`requeued 6 ${github.pulls[1].head}`);
		for (let minute = 1; minute <= 2; minute++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(github.refuse).toEqual([]);
		expect(github.mutations).toEqual([
			`enqueuePullRequest 6 ${github.pulls[1].head}`,
			`enqueuePullRequest 5 ${github.pulls[0].head}`,
		]);
	});

	test("a repair GitHub refuses to re-enqueue still alerts at the watcher's own pushed head", async () => {
		const { repo, state, context } = setup();
		const head = repo.pull(3, {
			"quest/m0/launch.md": LAUNCH(["a", "c"]),
			"quest/m0/c.md": "# [S] C\n\n## Goal\n\nC.\n",
		});
		repo.advance({ "quest/m0/launch.md": LAUNCH(["a", "b"]), "quest/m0/b.md": "# [S] B\n\n## Goal\n\nB.\n" });
		const github = { ...world([dropped(3, head, "merge_conflict")]), origin: repo.origin, now: Date.parse(at(7)) };
		github.refuseEnqueue = () => "Pull request is not mergeable";
		const { alerts, posted, grace } = recordAlerts(state, github);
		context.alerts = alerts;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("handback 3");
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-3")).not.toBe(head);
		await grace();
		expect(posted.map(({ key, event }) => [key, event])).toEqual([["queue:upstream/project:3", "merge_conflict"]]);
	});

	test("a required finding and an uncovered protected head keep distinct landing-stopped reasons", async () => {
		const { repo, state, context } = setup();
		const signal = dropped(5, repo.pull(5, { feature: "new" }));
		signal.activity = {
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: "https://github.com/upstream/project/pull/5#pullrequestreview-1",
						author: { __typename: "Bot", login: "rabbit" },
						body: "[P1] Drops the last frame",
						submittedAt: at(3),
						commit: { oid: signal.head },
					},
				],
			},
		};
		signal.requiredBy = { [signal.head]: ["rabbit[bot]"] };
		const protectedPull = dropped(6, repo.pull(6, { ".github/workflows/ci.yml": "new" }));
		const github = world(
			[signal, protectedPull],
			[5, 6].map((n) => waitingRun(n, repo.main())),
		);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(EJECTED.exec(github.comments[5].at(-1)!.body)?.[1]).toBe("unanswered_signal");
		expect(EJECTED.exec(github.comments[6].at(-1)!.body)?.[1]).toBe("unreviewed");
		expect(github.mutations).toEqual([]);
	});

	test("a runner that fails before a PR's code runs requeues it unfixed once, hands back a second failure, and pauses recovery when it fails another PR", async () => {
		const { repo, state, context } = setup();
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

		expect(await watch()).toEqual(["removed 5 failed_checks fix", `requeued 5 ${heads[0]}`]);
		drop(5, 20, "ci-1");
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "handback 5"]);
		expect(github.comments[5].at(-1)!.body).toContain("unchanged retry also failed");
		expect(warnings).toEqual([]);
		// The same runner failing another PR pauses recovery, so no dropped PR goes back to it until the pause ends.
		drop(6, 25, "ci-1");
		const until = new Date(Date.parse(at(56))).toISOString();
		expect(await watch()).toEqual(["removed 6 failed_checks fix", `paused ci-1 ${until}`]);
		expect(warnings).toEqual([
			`quest-land: runner ci-1 failed the builds of 5 and 6 before their code ran (Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum); paused taking dropped pull requests until ${until}`,
		]);
		drop(7, 30, "ci-2");
		expect(await watch()).toEqual(["removed 7 failed_checks fix"]);
		github.now = Date.parse(at(57));
		expect((await watch()).sort()).toEqual([`requeued 6 ${heads[1]}`, `requeued 7 ${heads[2]}`]);
		expect(warnings).toHaveLength(1);
	});

	/** A build of `number` dropped at `minute`, whose jobs ended as `[job conclusion, last step's conclusion]`. */
	const cutOff = (number: number, minute: number, base: string, ends: [string, string][]): Run => ({
		...failedRun(number, at(minute - 2), base),
		id: minute,
		jobs: ends.map(([conclusion, step], index) => ({
			id: minute * 10 + index,
			name: `job ${index}`,
			status: "completed",
			conclusion,
			steps: [
				{ name: "Set up job", conclusion: "success" },
				{ name: "Check and test", conclusion: step },
				{ name: "Complete job", conclusion: "success" },
			],
			// The setup names the same runner every time, which must not count against it.
			log: "Runner name: 'ci-1'\n##[group]Run just test\n##[error]The runner has received a shutdown signal.",
		})),
	});
	const SHUTDOWN: [string, string] = ["failure", "cancelled"];

	test("a runner shut down mid-step requeues each PR unfixed once, hands back a second failure, and never pauses recovery", async () => {
		const { repo, state, context } = setup();
		const base = repo.main();
		const heads = [5, 6].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const removal = (minute: number, before: string) => ({
			id: `R${minute}`,
			createdAt: at(minute),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before,
		});
		const github = {
			...world(
				[5, 6].map((number, index) => ({
					number,
					head: heads[index],
					enqueues: [{ createdAt: at(1), actor: "maintainer" }],
					removals: [removal(10 + index, heads[index])],
				})),
				[cutOff(5, 10, base, [SHUTDOWN, SHUTDOWN]), cutOff(6, 11, base, [SHUTDOWN])],
			),
			origin: repo.origin,
		};
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		github.now = Date.parse(at(12));
		expect((await watch()).sort()).toEqual([
			"removed 5 failed_checks fix",
			"removed 6 failed_checks fix",
			`requeued 5 ${heads[0]}`,
			`requeued 6 ${heads[1]}`,
		]);
		expect(github.comments[5].at(-1)!.body).toContain("its runner shut down during Check and test");
		github.pulls[0].queued = undefined;
		github.pulls[0].removals.push(removal(20, heads[0]));
		github.runs.push(cutOff(5, 20, base, [SHUTDOWN]));
		github.now = Date.parse(at(21));
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "handback 5"]);
		expect(github.comments[5].at(-1)!.body).toContain("unchanged retry also failed");
		expect(warnings).toEqual([]);
	});

	test("a transient infrastructure failure requeues each PR unfixed once after a minute, and never pauses recovery", async () => {
		const { repo, state, context } = setup();
		const base = repo.main();
		const heads = [5, 6].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const removal = (minute: number, before: string) => ({
			id: `R${minute}`,
			createdAt: at(minute),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before,
		});
		const failed = (number: number, minute: number): Run => {
			const run = cutOff(number, minute, base, [["failure", "failure"]]);
			run.jobs[0]!.log = ["Runner name: 'ci-1'", ...stepLog("just check", NIX_503, EXIT), ...TELEMETRY].join("\n");
			return run;
		};
		const github = {
			...world(
				[5, 6].map((number, index) => ({
					number,
					head: heads[index],
					enqueues: [{ createdAt: at(1), actor: "maintainer" }],
					removals: [removal(10, heads[index]!)],
				})),
				[failed(5, 10), { ...failed(6, 10), id: 11 }],
			),
			origin: repo.origin,
		};
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		github.now = Date.parse(at(10));
		expect((await watch()).sort()).toEqual(["removed 5 failed_checks fix", "removed 6 failed_checks fix"]);
		const comment = github.comments[5].at(-1)!.body;
		expect(comment).toContain("HTTP error 503");
		expect(comment).not.toContain("uploaded 3 files");
		github.now = Date.parse(at(11));
		expect((await watch()).sort()).toEqual([`requeued 5 ${heads[0]}`, `requeued 6 ${heads[1]}`]);
		expect(github.comments[5].at(-1)!.body).toContain("HTTP error 503");
		expect(existsSync(join(state, "runner-health.json"))).toBe(false);
		github.pulls[0].queued = undefined;
		github.pulls[0].removals.push(removal(20, heads[0]!));
		github.runs.push(failed(5, 20));
		github.now = Date.parse(at(20));
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "handback 5"]);
		expect(github.comments[5].at(-1)!.body).toContain("unchanged retry also failed");
		expect(warnings).toEqual([]);
	});

	test.each([1, 3])("a restarted watcher's alert quotes the failing step of each of %d failed jobs", async (count) => {
		const { repo, state, context } = setup();
		const head = repo.pull(5, { feature: "new" });
		const run = cutOff(5, 5, repo.main(), Array(count).fill(["failure", "failure"]));
		for (const job of run.jobs)
			job.log = [
				...stepLog("just check", ...Array(count > 1 ? 2_000 : 1).fill("compiling"), `FAIL ${job.name}`, EXIT),
				...LONG_TELEMETRY,
			].join("\n");
		const github = { ...world([dropped(5, head, "failed_checks")], [run]), origin: repo.origin };
		// The refused drop comment holds the handback until the next pass.
		github.refuse = ["#5 quest land watch: the merge queue removed"];
		github.now = Date.parse(at(6));
		expect(await watchPass(REPOSITORY, { state }, deps(github), { ...context })).toEqual([
			expect.stringContaining("will retry drop comment on PR 5"),
			"removed 5 failed_checks fix",
		]);
		const { alerts, posted, grace } = recordAlerts(state, github);
		github.now += IDLE_DELAY;
		expect(await watchPass(REPOSITORY, { state }, deps(github), { ...context, alerts })).toEqual(["handback 5"]);
		await grace();
		expect(posted).toHaveLength(1);
		for (const job of run.jobs) {
			expect(posted[0]!.body).toContain(`== Check / ${job.name}: failure at step Check and test (`);
			expect(posted[0]!.body).toContain(`FAIL ${job.name}\n${EXIT}`);
		}
		expect(posted[0]!.body).not.toContain("uploaded");
	});

	test.each<[string, [string, string][]]>([
		["a failed step", [["failure", "failure"]]],
		["a job past its timeout-minutes", [["cancelled", "cancelled"]]],
		["a shutdown beside a failed step", [SHUTDOWN, ["failure", "failure"]]],
	])("%s is handed back without a retry", async (_, ends) => {
		const { repo, state, context } = setup();
		const head = repo.pull(5, { "feature.txt": "new\n" });
		const github = {
			...world(
				[
					{
						number: 5,
						head,
						enqueues: [{ createdAt: at(1), actor: "maintainer" }],
						removals: [
							{ id: "R", createdAt: at(10), reason: "failed_checks", actor: "github-merge-queue", before: head },
						],
					},
				],
				[cutOff(5, 10, repo.main(), ends)],
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(11));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"handback 5",
		]);
	});

	/** A base whose `nix/hash` its `[land.generated]` command derives from `lock`. */
	const GENERATED = {
		"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash"]\n',
		lock: "1\n",
		"nix/hash": "1\n",
	};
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

	test.each(["merge", "generate"])("a cleared takeover leaves the contributor branch untouched on %s", async (kind) => {
		const { repo, state, context } = setup();
		repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n", "nix/hash": "2\n" });
		repo.advance(kind === "generate" ? { "nix/hash": "base\n" } : { other: "base\n" });
		const pull = dropped(5, head, "merge_conflict");
		pull.author = { login: "outside", association: "NONE" };
		pull.activity = {
			comments: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						author: { __typename: "User", login: "maintainer" },
						authorAssociation: "OWNER",
						body: "Maintainer decision: takeover",
					},
				],
			},
		};
		const reviews = reviewed(repo, head);
		reviews[head]![0]!.description = `Review, body ${await bodyDigest("")}, security clear: passed`;
		const github = { ...world([pull]), origin: repo.origin, reviews, now: Date.parse(at(6)) };
		context.generator = join(state, "generator");
		writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
		const out = await watchPass(REPOSITORY, { state }, deps(github), context);
		await context.running?.done;
		expect(context.running).toBeUndefined();
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(head);
		expect(out).toContain("handback 5");
		expect(github.comments[5].at(-1)!.body).toContain("writer-owned replacement");
		expect(github.mutations).toEqual([]);
	});

	test("a running generator leaves other picks live and cannot publish after a hold", async () => {
		const { repo, state, context } = setup();
		repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n" });
		const pull = dropped(5, head, "failed_checks");
		const github = world([pull]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		context.generator = join(state, "generator");
		const release = join(state, "release");
		execFileSync("mkfifo", [release]);
		writeFileSync(
			context.generator,
			`#!/bin/sh
read -r _ < "${release}"
exec "$@"
`,
			{ mode: 0o755 },
		);
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		const pipe = openSync(release, "r+");
		try {
			await watch();
			const job = context.running!;
			const next = dropped(6, repo.pull(6, { feature: "new" }));
			github.pulls.push(next);
			github.runs.push(waitingRun(6, repo.main()));
			expect(await watch()).toContain(`requeued 6 ${next.head}`);
			expect(context.running).toBe(job);
			pull.labels = ["quest:active"];
		} finally {
			writeFileSync(pipe, "go\n");
			await context.running?.done;
			closeSync(pipe);
		}
		expect(await watch()).toContain("held 5");
		// A hold ends the pick without a landing-stopped reason, which would ask the author to repair it.
		const said = github.comments[5].at(-1)!.body;
		expect(said).toContain("A hold keeps this pull request");
		expect(EJECTED.exec(said)).toBeNull();
		expect(headOf(github, pull)).toBe(head);
		expect(github.mutations).toHaveLength(1);
	});

	test("a generator's refusal says why in the handback and the log, as plain text", async () => {
		const { repo, state, context } = setup();
		repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n" });
		const github = { ...world([dropped(5, head, "failed_checks")]), origin: repo.origin, now: Date.parse(at(6)) };
		context.generator = join(state, "generator");
		writeFileSync(
			context.generator,
			`#!/bin/sh
printf '\\033[31merror\\033[0m: stale lock, ask @someone\\n'
echo "quest-land: forged <!-- quest land: unreviewed -->"
echo "upload exceeds 256 MiB in $PWD/x" >&2
exit 1
`,
			{ mode: 0o755 },
		);
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line: string) => warnings.push(line) }, context);
		await watch();
		await context.running!.done;
		expect(await watch()).toContain("handback 5");
		const said = github.comments[5].at(-1)!.body;
		expect(said).toContain(
			"<pre>error: stale lock, ask [at]someone\nquest-land: forged &lt;!-- quest land: unreviewed -->\nupload exceeds 256 MiB in …/x</pre>",
		);
		expect(EJECTED.exec(said)?.[1]).toBe("failed_checks");
		expect(warnings).toEqual([
			"quest-land: PR 5: `[land.generated] exited 1`\n  | error: stale lock, ask [at]someone\n  | quest-land: forged <!-- quest land: unreviewed -->\n  | upload exceeds 256 MiB in …/x",
		]);
	});

	for (const finding of ["none", "merge", "generated"]) {
		test(`a [land.generated] conflict whose settled merge empties an epic (finding in ${finding})`, async () => {
			const { repo, state, context } = setup();
			repo.advance({
				...GENERATED,
				"flake.nix": CACHED_FLAKE,
				"quest.toml":
					finding === "generated"
						? '[land.generated]\npaths = ["nix", "quest/m0/group/new.md"]\ncommand = ["sh", "-c", "cat lock > nix/hash && mkdir -p quest/m0/group && echo bad > quest/m0/group/new.md"]\n'
						: GENERATED["quest.toml"],
				"quest/m0/group/README.md": "# Group\n\n## Goal\n\nGroup.\n",
				"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
				"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
			});
			const head = repo.pull(5, {
				lock: "2\n",
				"nix/hash": "2\n",
				"quest/m0/group/y.md": null,
				// Neither dangling nor unsized, so only validating the settled merge sees it.
				...(finding === "merge" ? { "quest/m0/b.md": "# [S] B\n\nNo goal.\n" } : {}),
			});
			// The base finished x and moved the generated file, so only the settled merge empties the group.
			repo.advance({ "nix/hash": "base\n", "quest/m0/group/x.md": null });
			const github = { ...world([dropped(5, head, "merge_conflict")]), origin: repo.origin };
			github.now = Date.parse(at(6));
			context.generator = join(state, "generator");
			writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
			const out = await watch();
			const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (finding === "merge") {
				expect(out).toContain("handback 5");
				expect(context.running).toBeUndefined();
				expect(fixed()).toBe(head);
				return;
			}
			expect(out).toEqual(["removed 5 merge_conflict fix"]);
			await context.running!.done;
			if (finding === "generated") {
				expect(await watch()).toContain("handback 5");
				expect(fixed()).toBe(head);
				return;
			}
			expect(await watch()).toEqual([`requeued 5 ${fixed()}`]);
			expect(git(repo.origin, "show", `${fixed()}:nix/hash`)).toBe("2");
			expect(git(repo.origin, "ls-tree", "-r", "--name-only", fixed(), "--", "quest/m0/group")).toBe("");
		});
	}

	test("a conflict only in [land.generated] files is regenerated with no agent, and the PR's review carries", async () => {
		const { repo, state, context } = setup();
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
			removals: [{ id: "R1", createdAt: at(5), reason: "merge_conflict", actor: "github-merge-queue", before: head }],
			mergeState: "BLOCKED",
		};
		const github = { ...world([pull]), origin: repo.origin };
		github.reviews = reviewed(repo, head);
		github.now = Date.parse(at(6));

		context.generator = join(state, "generator");
		writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		expect(await watch()).toEqual(["removed 5 merge_conflict fix"]);
		await context.running!.done;
		const result = await watch();
		const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(result).toEqual([`requeued 5 ${fixed()}`]);
		// The watcher's own commit merges the base into the reviewed head, regenerated from the merged lockfile.
		expect(git(repo.origin, "rev-parse", `${fixed()}^1`, `${fixed()}^2`).split("\n")).toEqual([head, base]);
		expect(git(repo.origin, "show", `${fixed()}:nix/hash`)).toBe("2");
		expect(git(repo.origin, "show", `${fixed()}:other.txt`)).toBe("base");
		expect(github.mutations).toEqual([`enablePullRequestAutoMerge 5 ${fixed()}`]);

		const first = fixed();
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

		expect(await watch()).toEqual(["removed 5 merge_conflict fix"]);
		await context.running!.done;
		const next = await watch();
		expect(next).toContain(`requeued 5 ${fixed()}`);
		expect(git(repo.origin, "rev-parse", `${fixed()}^1`, `${fixed()}^2`).split("\n")).toEqual([first, newer]);
		expect(carriedBy(state, 5, fixed())).toEqual({ heads: [head, first], picked: at(1) });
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
		"quest: ran unit:packages/cache (miss, failed)",
		"quest: 1 failed",
	].join("\n");
	expect(failedUnits(log)).toEqual(["unit:packages/core", "bench", "soak", "gone", "unit:packages/cache"]);
	expect(redSuites(log, parsed.manifest)).toEqual({
		suites: new Map([
			["unit", ["queue > drops a stale head", "queue > keeps order", "unit:packages/cache", "unit:packages/core"]],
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

describe("the watcher's red suites", () => {
	function setup(files: Record<string, string | null> = {}) {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const context: Recovery = {
			root,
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
			{ ...scheduled(11, base, {}), conclusion: "cancelled" },
		);
		const { alerts, posted } = recordAlerts(state, github);
		context.alerts = alerts;
		const first = await watchPass(REPOSITORY, { state }, deps(github), context);
		github.runs.pop();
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
		// The run's own CI alert has this key.
		expect(posted).toEqual([
			{
				source: "red_suite",
				key: "ci:upstream/project:Nightly:main",
				title: "upstream/project: file the red suite unit",
				repo: "upstream/project",
				body: expect.stringContaining("- `render`\n- `unit:packages/core`"),
				url: "https://github.com/upstream/project/actions/runs/10",
				ref: "main",
				event: "schedule",
			},
		]);

		// A new failing test updates the open filing's pull request in place, which a push takes out of the queue.
		pull.queued = undefined;
		// A run's name is its expanded `run-name`, not its workflow's.
		github.runs.push({ ...scheduled(12, base, { "windows / x64": red("render", "resize") }), name: "Nightly #12" });
		const updated = await watchPass(REPOSITORY, { state }, deps(github), context);
		const next = git(repo.origin, "rev-parse", `refs/heads/${pull.branch}`);
		expect(updated).toEqual([`red update unit ${next}: resize`, "red filed unit 2"]);
		expect(git(repo.origin, "rev-parse", `${next}^`)).toBe(base);
		expect(git(repo.origin, "show", `${next}:quest/m0/red/unit.md`)).toContain(
			"- `render`\n- `resize`\n- `unit:packages/core`",
		);
		expect(github.pulls).toHaveLength(2);
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`, `enqueuePullRequest 2 ${next}`]);
		expect(posted.slice(1).map(({ key, url, body }) => [key, url, body.includes("`resize`")])).toEqual([
			["ci:upstream/project:Nightly:main", "https://github.com/upstream/project/actions/runs/12", true],
		]);
		// It lands, after a restart: its opening was already said.
		git(repo.origin, "update-ref", "refs/heads/main", next);
		const restarted = recordAlerts(state, github);
		context.alerts = restarted.alerts;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readRed(state).filings).toEqual([]);
		expect(restarted.posted).toEqual([]);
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
			`at \`${base}\`: [test](https://github.com/upstream/project/actions/runs/11/job/110)`,
		);
		const lint = git(repo.origin, "rev-parse", `refs/heads/${github.pulls[2]!.branch}`);
		expect(git(repo.origin, "show", `${lint}:quest/0.22.x/red/lint.md`)).toEndWith(
			`at \`${base}\`: [lint](https://github.com/upstream/project/actions/runs/11/job/111)`,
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

const LANDING_MANIFEST = `${RED_MANIFEST}
[land.landing_checks.kuic]
workflow = "landing.yml"
artifact = "kuic-landing"
file = "report/landing.json"
`;

describe("the watcher's landing checks", () => {
	function setup() {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const context: Recovery = { root, token: async () => "token", read: readRemote };
		const land = (head: string) => git(repo.origin, "update-ref", "refs/heads/main", head);
		land(repo.pull(1, { "quest.toml": LANDING_MANIFEST }));
		const github = {
			...world([{ number: 1, head: repo.main(), branch: "main", removals: [], enqueues: [] }]),
			origin: repo.origin,
		};
		github.now = Date.parse(at(59));
		return { repo, state, context, github, land };
	}

	const sha = (char: string) => char.repeat(40);
	/** A report as the check's artifact holds it, for the landing `sha`. */
	const report = (landing: string, outcome: string, extra: Record<string, unknown> = {}) =>
		JSON.stringify({ version: 1, sha: landing, pull: 7, outcome, details: [], ...extra });
	/**
	 * Attempt `attempt` of the landing check's push run `id` on `landing`, which uploaded `body` as its report, or no
	 * artifact for null; `earlier` are the artifacts earlier attempts uploaded.
	 */
	const pushed = (
		id: number,
		landing: string,
		body: string | null,
		{ attempt = 1, earlier = [] as NonNullable<Run["artifacts"]>, conclusion = "failure" } = {},
	): Run => {
		const started = new Date(Date.parse(at(id)) + (attempt - 1) * 1000).toISOString().replace(".000", "");
		return {
			id,
			name: "Landing",
			event: "push",
			head_branch: "main",
			head_sha: landing,
			html_url: `https://github.com/upstream/project/actions/runs/${id}`,
			run_attempt: attempt,
			workflow_id: 2,
			path: ".github/workflows/landing.yml",
			created_at: at(id),
			run_started_at: started,
			conclusion,
			artifacts: [
				...earlier,
				...(body === null
					? []
					: [
							{
								id: id * 10 + attempt,
								name: "kuic-landing",
								created_at: started,
								zip: zip({ "report/landing.json": body }),
							},
						]),
			],
			jobs: [],
		};
	};

	test("each failing landing is filed once in the first milestone with its evidence, and a green, accepted, or rerun one files nothing", async () => {
		const { repo, state, context, github } = setup();
		const base = repo.main();
		github.runs.push(
			pushed(10, sha("a"), report(sha("a"), "pass"), { conclusion: "success" }),
			pushed(11, sha("b"), report(sha("b"), "regression", { details: ["control `x`\nmoved +3%", "fn y moved -2%"] })),
			// A consecutive failure is its own landing.
			pushed(12, sha("c"), report(sha("c"), "measurement_failure", { pull: null })),
			pushed(13, sha("d"), report(sha("d"), "accepted")),
			{ ...pushed(14, sha("e"), report(sha("e"), "regression")), conclusion: "cancelled" },
			// Another workflow's push run is not the check's.
			{ ...pushed(15, sha("f"), report(sha("f"), "regression")), path: ".github/workflows/other.yml" },
		);
		const { alerts, posted } = recordAlerts(state, github);
		context.alerts = alerts;
		const first = await watchPass(REPOSITORY, { state }, deps(github), context);
		// Only a regression alerts: a landing nothing measured may be fine.
		expect(posted.map(({ source, key, url, event }) => [source, key, url, event])).toEqual([
			[
				"landing_check",
				`landing:upstream/project:kuic:${sha("b")}`,
				"https://github.com/upstream/project/actions/runs/11",
				"push",
			],
		]);
		const regression = github.pulls.find((item) => item.number === 2)!;
		const failure = github.pulls.find((item) => item.number === 3)!;
		expect(regression.branch).toMatch(/^quest-land\/landing-kuic-[0-9a-f]{12}$/);
		const head = git(repo.origin, "rev-parse", `refs/heads/${regression.branch}`);
		const measured = git(repo.origin, "rev-parse", `refs/heads/${failure.branch}`);
		expect(first).toEqual([
			`landing file kuic ${"b".repeat(12)} regression ${head}`,
			`landing file kuic ${"c".repeat(12)} measurement_failure ${measured}`,
			`landing filed kuic ${"b".repeat(12)} 2`,
			`landing filed kuic ${"c".repeat(12)} 3`,
		]);
		expect(github.pulls).toHaveLength(3);
		expect(git(repo.origin, "rev-parse", `${head}^`)).toBe(base);
		const quest = `quest/m0/landing/kuic-${"b".repeat(12)}-regression.md`;
		expect(git(repo.origin, "diff", "--name-only", base, head).split("\n")).toEqual([
			"quest/m0/landing/README.md",
			quest,
		]);
		expect(
			git(repo.origin, "show", `${head}:${quest}`),
		).toBe(`# [S] Fix the kuic regression from ${"b".repeat(12)} on main

## Goal

The landing check \`kuic\` found that landing \`${sha("b")}\` ([#7](https://github.com/upstream/project/pull/7)) regressed \`main\`. Fix the regression, or delete this quest to accept it with the decision recorded in that pull request. quest-land filed it from the check's push run.

## Plan

- control \`x\` moved +3%
- fn y moved -2%

Landing evidence:

- Check: \`kuic\`
- Landing: \`${sha("b")}\`
- Pull request: [#7](https://github.com/upstream/project/pull/7)
- Run: [Landing run 11 attempt 1](https://github.com/upstream/project/actions/runs/11)
- Run ID: \`11\`
- Attempt: \`1\`
- Outcome: \`regression\``);
		// The filing quest carries the structured evidence used by batch jobs.
		const remeasure = git(
			repo.origin,
			"show",
			`${measured}:quest/m0/landing/kuic-${"c".repeat(12)}-measurement_failure.md`,
		);
		expect(remeasure).toStartWith(`# [S] Measure the kuic landing check on ${"c".repeat(12)} on main\n`);
		expect(remeasure).toContain("stays eligible for batch counting");
		expect(remeasure).toContain("- Pull request: none\n");
		expect(remeasure).toEndWith("- Outcome: `measurement_failure`");
		expect(regression.title).toBe(`quest land: file the kuic regression landing ${"b".repeat(12)}`);
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`, `enqueuePullRequest 3 ${measured}`]);
		// The filings add no `quest check` finding.
		expect(findings(repo.origin, head)).toEqual(findings(repo.origin, base));
		expect(findings(repo.origin, measured)).toEqual(findings(repo.origin, base));

		// A restart reads nothing again, and a rerun of a filed landing files nothing while its filing is open.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		const earlier = github.runs[1]!.artifacts!;
		github.runs[1] = pushed(11, sha("b"), report(sha("b"), "regression"), { attempt: 2, earlier });
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		// A cancelled run that later measures a regression files it.
		github.runs[4] = pushed(14, sha("e"), report(sha("e"), "regression"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"e".repeat(12)} regression [0-9a-f]{40}$`)),
			`landing filed kuic ${"e".repeat(12)} 4`,
		]);
	});

	test("a filed landing stays filed after its quest lands and is deleted, and a closed filing's landing is filed again by a later attempt", async () => {
		const { repo, state, context, github, land } = setup();
		github.runs.push(pushed(10, sha("b"), report(sha("b"), "measurement_failure")));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		const filing = github.pulls.find((item) => item.number === 2)!;
		const filed = git(repo.origin, "rev-parse", `refs/heads/${filing.branch}`);
		land(filed);
		filing.state = "MERGED";
		filing.queued = undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readLanding(state).filings).toEqual([]);
		// A maintainer deletes the measurement-failure quest; a rerun that regresses files its distinct outcome quest.
		land(
			repo.pull(20, {
				[`quest/m0/landing/kuic-${"b".repeat(12)}-measurement_failure.md`]: null,
				"quest/m0/landing/README.md": null,
			}),
		);
		const earlier = github.runs[0]!.artifacts!;
		github.runs[0] = pushed(10, sha("b"), report(sha("b"), "regression"), { attempt: 2, earlier });
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"b".repeat(12)} regression [0-9a-f]{40}$`)),
			`landing filed kuic ${"b".repeat(12)} 3`,
		]);
		expect(github.pulls).toHaveLength(3);
		const measurement = github.pulls.find((item) => item.number === 3)!;
		measurement.state = "CLOSED";
		measurement.queued = undefined;

		// A filing whose pull request a maintainer closes unlanded is forgotten, and a later attempt files it anew.
		github.runs.push(pushed(11, sha("c"), report(sha("c"), "regression")));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		const closed = github.pulls.find((item) => item.number === 4)!;
		closed.state = "CLOSED";
		closed.queued = undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readLanding(state).filings).toEqual([]);
		const before = github.runs[1]!.artifacts!;
		github.runs[1] = pushed(11, sha("c"), report(sha("c"), "regression"), { attempt: 2, earlier: before });
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"c".repeat(12)} regression [0-9a-f]{40}$`)),
			`landing filed kuic ${"c".repeat(12)} 5`,
		]);
	});

	test("a missing, expired, deleted, or malformed report is said once, and a failed download is read again", async () => {
		const { state, context, github } = setup();
		const url = (id: number) => `https://github.com/upstream/project/actions/runs/${id}`;
		const missing = pushed(10, sha("a"), null);
		// Only an artifact uploaded since the attempt started is its own.
		const stale = pushed(11, sha("b"), null, {
			attempt: 2,
			earlier: pushed(11, sha("b"), report(sha("b"), "regression")).artifacts,
		});
		const expired = pushed(12, sha("c"), report(sha("c"), "regression"));
		expired.artifacts![0]!.expired = true;
		const deleted = pushed(13, sha("d"), report(sha("d"), "regression"));
		deleted.artifacts![0]!.zip = null;
		const other = pushed(14, sha("e"), report(sha("f"), "regression"));
		const malformed = pushed(15, sha("e"), "{");
		const unknown = pushed(16, sha("e"), report(sha("e"), "regressed"));
		const wrong = pushed(17, sha("e"), null);
		wrong.artifacts!.push({
			id: 171,
			name: "kuic-landing",
			created_at: at(17),
			zip: zip({ "landing.json": "{}" }),
		});
		github.runs.push(missing, stale, expired, deleted, other, malformed, unknown, wrong);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			`landing unfiled kuic ${url(10)}: it uploaded no artifact named kuic-landing`,
			`landing unfiled kuic ${url(11)}: it uploaded no artifact named kuic-landing`,
			`landing unfiled kuic ${url(12)}: its artifact kuic-landing expired before it was read`,
			`landing unfiled kuic ${url(13)}: its artifact kuic-landing was deleted before it was read`,
			`landing unfiled kuic ${url(14)}: its report names ${sha("f")}, not the run's head ${sha("e")}`,
			expect.stringMatching(new RegExp(`^landing unfiled kuic ${url(15)}: its report is not JSON`)),
			`landing unfiled kuic ${url(16)}: malformed landing report: outcome is not one of pass, accepted, regression, measurement_failure`,
			`landing unfiled kuic ${url(17)}: its artifact kuic-landing holds no report/landing.json`,
		]);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.pulls).toHaveLength(1);

		// Storage failing leaves the run, and the check's later runs, for the next pass; a refused signed URL is
		// asked for again at once.
		github.runs.push(
			pushed(20, sha("b"), report(sha("b"), "regression")),
			pushed(21, sha("c"), report(sha("c"), "regression")),
		);
		github.storage = [503, 503, 503, 503, 503];
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"landing unread kuic: Error: storage HTTP 503 for /repos/upstream/project/actions/artifacts/201/zip",
		]);
		github.storage = [403];
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"b".repeat(12)} regression `)),
			expect.stringMatching(new RegExp(`^landing file kuic ${"c".repeat(12)} regression `)),
			`landing filed kuic ${"b".repeat(12)} 2`,
			`landing filed kuic ${"c".repeat(12)} 3`,
		]);
	});
});

test("a landing check's report validates its version and fields", () => {
	const good = { sha: "a".repeat(40), pull: null, outcome: "pass", details: [" a\n b "] };
	expect(parseLandingReport(JSON.stringify({ ...good, version: 1 }))).toEqual({
		...good,
		version: 1,
		details: ["a b"],
	});
	const refused = (value: unknown) => () => parseLandingReport(JSON.stringify(value));
	const valid = { ...good, version: 1 };
	expect(refused([])).toThrow("it is not an object");
	expect(parseLandingReport(JSON.stringify({ ...valid, extra: 1 }))).toEqual({
		...good,
		version: 1,
		details: ["a b"],
	});
	expect(refused({ ...valid, version: 2 })).toThrow("version");
	expect(refused(good)).toThrow("version");
	expect(refused({ ...valid, sha: "abc" })).toThrow("sha is");
	expect(refused({ ...valid, pull: 0 })).toThrow("pull is");
	expect(refused({ ...valid, pull: "7" })).toThrow("pull is");
	expect(refused({ ...valid, details: "x" })).toThrow("details is not a list");
	expect(refused({ ...valid, details: Array(101).fill("x") })).toThrow("details holds more than 100");
	expect(refused({ ...valid, details: [" "] })).toThrow("details[0] is");
	expect(refused({ ...valid, details: ["x".repeat(1001)] })).toThrow("details[0] is longer than 1000");
	expect(refused({ ...valid, pull: undefined })).toThrow("pull is");
});
