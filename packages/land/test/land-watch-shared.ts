// The fake of the GitHub records the watcher reads, which the land-watch test files share; they are one suite split so
// `bun test --parallel` runs its files in separate workers.

import { expect } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { committedSources } from "@kixel-ai/quest-cli/quest/tree";
import { configure, GIT_SETTINGS, initRepository, readRemote, tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { parse as parseDoc } from "@kixel-ai/quest-core/doc";
import { check as checkDocs } from "@kixel-ai/quest-core/rules";
import type { GitHubDependencies } from "@kixel-ai/quest-github/client";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import { type Alert, Alerts } from "../src/land-alerts";
import { privateRepository } from "../src/land-daemon";
import type { Recovery } from "../src/land-recovery";

export const REPOSITORY = { owner: "upstream", repo: "project" };

/** Alerts kept in `state`, and each one posted, which the receiver acknowledges. */
export function recordAlerts(state: string) {
	const posted: Alert[] = [];
	const alerts = new Alerts({ url: "https://alerts.example/alerts", token: "secret" }, state, {
		now: () => 0,
		warn: () => {},
		fetch: (async (_input, init) => {
			posted.push(JSON.parse(String(init?.body)));
			return Response.json({ action: "started", threadId: "t" });
		}) as typeof fetch,
	});
	return { alerts, posted };
}

export const BASE = "b".repeat(40);

/** The base the merge group was built on, which its branch names. */
export const BUILT = "c".repeat(40);

export const HEAD = "a".repeat(40);

/** A merge group commit, which a removal names as its `beforeCommit`. */
export const GROUP = "9".repeat(40);

export const APP = "moq-bot";

export interface Removed {
	id: string;
	createdAt: string;
	reason: string;
	actor: string;
	enqueuer?: string;
	before?: string | null;
}

export interface Added {
	createdAt: string;
	actor: string;
}

export interface Pull {
	number: number;
	/** Its head, unless the world has an upstream repository, where its branch holds it. */
	head: string;
	removals: Removed[];
	enqueues: Added[];
	state?: string;
	draft?: boolean;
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
	arm?: { commitBody: string; enabledBy: { __typename: string; login: string } };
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
	/** The person who pushed its branch, its author by default. */
	pusher?: string;
	/** Its reviews, threads, and comments as the signal reader reads them; none by default. */
	activity?: Record<string, unknown>;
	/** Its `updatedAt` timestamp in OPEN, when testing signal caching across passes. */
	updatedAt?: string;
	/** How many checks its head has in OPEN; none by default. */
	checkCount?: number;
	/** The accounts that post a commit status its base requires, by commit; none by default. */
	requiredBy?: Record<string, string[]>;
}

export interface Job {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	steps?: { name: string; conclusion: string | null }[];
	log?: string;
}

export interface Run {
	id: number;
	name: string;
	head_branch: string;
	head_sha: string;
	created_at: string;
	updated_at?: string;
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

export interface World {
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
	/**
	 * The `quest review` statuses set on each commit, oldest first; GitHub's listing keeps only each commit's newest. By
	 * default a passing one, which trips no `Ask first` gate, is on each PR's head.
	 */
	reviews?: Record<string, Record<string, unknown>[]>;
}

export const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 12, minutes)).toISOString().replace(".000", "");

export function world(pulls: Pull[], runs: Run[] = []): World {
	return { pulls, runs, comments: {}, requests: [], mutations: [], now: Date.parse(at(0)) };
}

/** A PR's head: its branch in the upstream repository, when the world has one. */
export function headOf(world: World, pull: Pull): string {
	return world.origin ? git(world.origin, "rev-parse", `refs/heads/${branchOf(pull)}`) : pull.head;
}

export const branchOf = (pull: Pull) => pull.branch ?? `branch-${pull.number}`;

export const labelsOf = (pull: Pull) => ({ nodes: (pull.labels ?? []).map((name) => ({ name })) });

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** GitHub's compare of the base `ref` with `head`: their merge base. */
const forkOf = (world: World, ref: string, head: string) =>
	world.origin ? git(world.origin, "merge-base", /^[0-9a-f]{40}$/.test(ref) ? ref : `refs/heads/${ref}`, head) : GROUP;

/** The maintainer's passing `quest review` status on `head`, whose description ends in `rest`. */
export const passed = (world: World, head: string, rest = ", asks none", base = "main") => ({
	id: `SC_${head.slice(0, 8)}`,
	state: "SUCCESS",
	description: `Review: passed${rest}`,
	targetUrl: `https://github.com/upstream/project/compare/${forkOf(world, base, head)}...${head}`,
	createdAt: at(-90),
	creator: { __typename: "User", login: "maintainer" },
});

function passing(world: World, number: number): NonNullable<World["reviews"]> {
	const pull = world.pulls.find((item) => item.number === number)!;
	const head = headOf(world, pull);
	return { [head]: [passed(world, head, undefined, pull.base)] };
}

export function removalNode(event: Removed) {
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
export function pushes(world: World, pull: Pull) {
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
export function removalPage(pull: Pull, since: string, after: unknown) {
	const all = pull.removals.filter((event) => event.createdAt >= since);
	const start = typeof after === "string" ? Number(after) : 0;
	const end = Math.min(start + 2, all.length);
	return {
		nodes: all.slice(start, end).map(removalNode),
		pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
	};
}

export function deps(world: World): GitHubDependencies {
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
					const nodes = Object.entries(world.reviews ?? passing(world, variables.number)).map(([oid, set]) => ({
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
				if (query.includes("query FileTexts(")) {
					const { origin } = world;
					const text = (path: string) => {
						if (!origin) return null;
						const { status, stdout } = spawnSync("git", ["-C", origin, "show", path], { encoding: "utf8" });
						return status === 0 ? { text: stdout, isTruncated: false } : null;
					};
					const files = Object.entries(variables).filter(([name]) => /^f\d+$/.test(name));
					const repository = Object.fromEntries(files.map(([name, path]) => [name, text(String(path))]));
					return Response.json({ data: { repository } });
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
				if (query.includes("statusCheckRollup") && !query.includes("pullRequests(states: OPEN")) {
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
					pull.arm = undefined;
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
					if (mutation === "enablePullRequestAutoMerge") {
						pull.armed = now;
						pull.arm = { commitBody: variables.body ?? "", enabledBy: { __typename: "Bot", login: APP } };
					} else {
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
						autoMergeRequest: pull.armed ? { mergeMethod: "MERGE", commitBody: variables.body ?? null } : null,
						isMergeQueueEnabled: true,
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
								title: pull.title ?? `PR ${pull.number}`,
								body: pull.body ?? "",
								repository: { nameWithOwner: "upstream/project" },
								state: pull.state ?? "OPEN",
								isDraft: !!pull.draft,
								baseRefName: pull.base ?? "main",
								headRefName: branchOf(pull),
								headRefOid: headOf(world, pull),
								mergeStateStatus: pull.mergeState ?? "CLEAN",
								reviewDecision: pull.reviewDecision ?? null,
								mergeQueueEntry: pull.queued ? { enqueuedAt: pull.queued } : null,
								autoMergeRequest: pull.armed ? { enabledAt: pull.armed, ...pull.arm } : null,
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
								autoMergeRequest: pull.armed
									? { enabledAt: pull.armed, mergeMethod: "MERGE", commitBody: "", ...pull.arm }
									: null,
								isMergeQueueEnabled: true,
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
											autoMergeRequest: pull.armed ? { enabledAt: pull.armed, commitBody: "", ...pull.arm } : null,
											commits: {
												nodes: [
													{
														commit: {
															oid: headOf(world, pull),
															statusCheckRollup: pull.checkCount ? { contexts: { totalCount: pull.checkCount } } : null,
														},
													},
												],
											},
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
				const status = url.searchParams.get("status");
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
								(!branch || run.head_branch === branch) &&
								(!status || (run.status ?? "completed") === status),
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
				const from = forkOf(world, base!, head!);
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
				const pull = world.pulls.find(
					(item) => branchOf(item) === url.searchParams.get("ref")?.replace("refs/heads/", ""),
				)!;
				world.onActivity?.(pull);
				if (world.unlisted?.includes(pull.number)) return Response.json([]);
				const actor = pull.pusher
					? { login: pull.pusher, type: "User" }
					: { login: pull.author?.login ?? "maintainer", type: pull.author?.bot ? "Bot" : "User" };
				return Response.json(
					pushes(world, pull).map((row, index, rows) => ({
						...row,
						...(index === rows.length - 1 && { activity_type: "branch_creation" }),
						before: rows[index + 1]?.after ?? "0".repeat(40),
						actor,
					})),
				);
			}
			throw new Error(`unexpected request: ${path}`);
		}) as typeof fetch,
	};
}

export const failedRun = (number: number, created: string, built = BUILT): Run => ({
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

/** A job log whose self-hosted runner `runner` warned of a full disk in its job-started hook, then failed before any step. */
export const brokenRunner = (runner: string) =>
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

/** One step's log: its header, then `output`. */
export const stepLog = (script: string, ...output: string[]) => [
	`##[group]Run ${script}`,
	script,
	"shell: bash",
	"##[endgroup]",
	...output,
];

export const EXIT = "##[error]Process completed with exit code 1.";

// Trimmed from https://github.com/kixel-ai/quest/actions/runs/51987062945/job/160736449934 (PR #2714).
// The runner wraps each substep, including skipped ones, but never emits an end for queue-run itself.
export const queueRun = (diagnostic = "quest: test-packages:@kixel-ai/quest-server failed in 36.6s: exit 1") => [
	"##[group]Run kixel-ai/quest/.github/actions/queue-run@e5a1438226b1cccfaa95624d3a657bbc62b4e424",
	"with:",
	"  mbx: false",
	"  check-picks: true",
	"  base: main",
	"##[endgroup]",
	"##[start-action display=Check the inputs and the candidate ref;id=__self.__run]",
	'##[group]Run refuse() { echo "::error::$1" >&2; exit 1; }',
	"##[endgroup]",
	"##[end-action id=__self.__run;outcome=success;conclusion=success;duration_ms=10]",
	"##[start-action display=Find the base and the picks;id=__self.picks]",
	'##[group]Run bash "$GITHUB_ACTION_PATH/picks.sh"',
	"##[endgroup]",
	"##[end-action id=__self.picks;outcome=success;conclusion=success;duration_ms=1365]",
	"##[start-action display=Set up mbx;id=__self.__run_3]",
	"##[end-action id=__self.__run_3;outcome=skipped;conclusion=skipped;duration_ms=0]",
	"##[start-action display=Build the candidate;id=__self.__run_4]",
	"##[group]Run # `quest test` diffs against QUEST_LAND_BASE when passed no --base.",
	"##[endgroup]",
	diagnostic,
	EXIT,
	"##[end-action id=__self.__run_4;outcome=failure;conclusion=failure;duration_ms=40850]",
];

export const TELEMETRY = stepLog("upload-timings", "uploaded 3 files");

export const CACHE = "https://cache.test/private/752c2s8wcx7wib2nw610lkv7ysk416f4.narinfo";

export const NIX_503 = `error: unable to download '${CACHE}': HTTP error 503`;

/** The launch quest, which every quest the PRs plan or finish blocks: the list they all edit. */
export const LAUNCH = (entries: string[]) =>
	`# [S] Launch\n\n## Goal\n\nLaunch.\n\n## Required\n\n${entries.map((entry) => `- [${entry}](/quest/m0/${entry}.md)`).join("\n")}\n`;

/** github.com's `upstream/project` on disk: main, and each PR's branch `branch-<n>`, also at `refs/pull/<n>/head`. */
export function upstream() {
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

/** An upstream, the watcher's state, and the checkout its recovery merges in. */
export function recoverySetup() {
	const repo = upstream();
	const state = tempDir();
	const root = privateRepository(state);
	configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
	const context: Recovery = { root, token: async () => "token", read: readRemote };
	return { repo, state, context };
}

/** An enqueued PR the queue removed at `head`. */
export function dropped(number: number, head: string, reason = "checks_timed_out"): Pull {
	return {
		number,
		head,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [{ id: `R${number}`, createdAt: at(5), actor: "github-merge-queue", before: head, reason }],
	};
}

export function waitingRun(number: number, base: string): Run {
	const run = failedRun(number, at(3), base);
	run.id = number;
	run.jobs = [{ id: number, name: "test", status: "queued", conclusion: null, log: "" }];
	return run;
}

/** `quest check`'s findings on the quest tree at `commit`. */
export function findings(root: string, commit: string): string[] {
	const read = committedSources(root, commit, null);
	return checkDocs(
		read.sources.map((source) => parseDoc(source.path, source.text)),
		read.exists,
	).map((finding) => finding.message);
}
