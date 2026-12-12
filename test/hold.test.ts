// `quest iterate`, `ready`, `merge`, and `release`, against a PR replayed in memory.

import { createHash } from "node:crypto";
import { describe, expect, mock, test } from "bun:test";

import type { GitHubDependencies, ObjectValue } from "../packages/core/src/github/client";
import { finish, land, release, take } from "../packages/cli/src/hold";
import { withoutHandBack } from "../packages/core/src/core";
import { attestation, bodyDigest, reviewTarget } from "../packages/core/src/github/review-trust";
import { commit, git, gitRoutes, repository } from "./git-history";
import { type Output, main } from "../packages/cli/src/main";
import { Refusal } from "../packages/core/src/core";
import * as landedModule from "../packages/cli/src/landed";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

// `quest merge` through main would fetch the PR from GitHub to check it; these PRs exist only in memory.
mock.module("../packages/cli/src/landed", () => ({
	...landedModule,
	landingCheck: () => async () => [],
}));

const PR = { owner: "example", repo: "project", number: 7 };
const URL_ = "https://github.com/example/project/pull/7";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGE_GROUP = "d".repeat(40);
/** The head's merge base with the base. */
const FORK = "f".repeat(40);
/** A landing check that finds nothing. */
const clean = async () => [];

interface Event {
	__typename: "LabeledEvent" | "AutoMergeEnabledEvent" | "AddedToMergeQueueEvent";
	id: string;
	createdAt: string;
	label?: { name: string };
}

/** One PR on GitHub: its labels, timeline, and landing state. */
class FakePull {
	state = "OPEN";
	draft = false;
	body = "Summary.";
	/** The PR's author as GitHub's REST API shows it. */
	author = { login: "maintainer", association: "OWNER" };
	fork = false;
	/** The head's fork was deleted; GitHub then shows no head repository. */
	headDeleted = false;
	viewerDidAuthor = false;
	viewerCanLabel = true;
	head = HEAD;
	mergeState = "BLOCKED";
	/** GitHub's review decision, null when the base requires no review. */
	reviewDecision: string | null = null;
	queue = false;
	allowAutoMerge: boolean | null = true;
	/** The repository's merge method settings, hidden from the token when null. */
	methods: Record<string, boolean> | null = null;
	baseRef = "main";
	/** Runs after each pull request read, to change it between reads. */
	afterRead?: () => void;
	comparison = "ahead";
	/** Runs on each base comparison, the last request before landing. */
	afterCompare?: () => void;
	base = BASE;
	readonly comparisons: string[] = [];
	/** Check names the base branch's rulesets require. */
	required: string[] = [];
	/** The base branch's other ruleset rules. */
	rules: ObjectValue[] = [];
	/** The head's check runs, as its `statusCheckRollup` lists them. */
	checks: ObjectValue[] = [];
	/** The PR's reviews, threads, and comments as the signal reader reads them, and its head's commit time. */
	activity: ObjectValue = {};
	committed = "2026-10-21T11:00:00Z";
	/** The head's workflow runs, as `GET /actions/runs` lists them. */
	runs: ObjectValue[] = [];
	autoMerge: ObjectValue | null = null;
	pushes: ObjectValue[] = [];
	queueEntry: ObjectValue | null = null;
	labels: string[] = [];
	events: Event[] = [];
	/** Mutations and label writes, in order. */
	readonly writes: string[] = [];
	beforeAutoMerge?: () => string | undefined;
	afterAutoMerge?: () => void;
	dropLandingReply = false;
	confirmations = 0;
	/** The error GitHub answers `enqueuePullRequest` with, if any. */
	beforeEnqueue?: () => { message: string; type?: string } | undefined;
	reads = 0;
	/** The base's RISK.md, absent when null. */
	risk: string | null = null;
	/** The paths the PR changes, as GitHub's compare lists them. */
	files: string[] = [];
	/** Each commit's diff from the base, by SHA; its SHA by default, so no two commits share one. */
	diffs: Record<string, string> = {};
	/** The commits whose diff GitHub refuses to render, as one too large. */
	unrenderable = new Set<string>();
	/** The accounts whose repository permission GitHub refuses to show. */
	forbidden = new Set<string>();
	/** The `quest review` status on each commit, as GraphQL's `StatusContext` gives it. */
	statuses: Record<string, ObjectValue> = {};
	/** A real repository's commits, trees, blobs, and comparisons other than the head's with the base. */
	git?: (url: URL, init?: RequestInit) => Promise<Response | undefined>;
	private clock = Date.parse("2026-10-21T12:00:00Z");

	/** Add a label as GitHub does: re-adding one already on the PR records no event. */
	label(name: string): string | undefined {
		if (this.labels.includes(name)) return undefined;
		this.labels.push(name);
		return this.event("LabeledEvent", { label: { name } });
	}

	event(type: Event["__typename"], extra: Partial<Event> = {}): string {
		const id = `${type}_${this.events.length + 1}`;
		this.events.push({ __typename: type, id, createdAt: new Date(this.clock++).toISOString(), ...extra });
		return id;
	}

	deps(warnings: string[] = []): GitHubDependencies {
		return {
			fetch: async (input, init) => this.handle(new URL(String(input)), init ?? {}),
			now: () => this.clock,
			sleep: async () => undefined,
			token: "token",
			quota: "wait",
			warn: (message) => warnings.push(message),
		};
	}

	private async handle(url: URL, init: RequestInit): Promise<Response> {
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as ObjectValue) : {};
		const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
		if (url.pathname === "/repos/example/project")
			return json(200, {
				...(this.allowAutoMerge === null ? {} : { allow_auto_merge: this.allowAutoMerge }),
				...this.methods,
			});
		if (url.pathname === "/graphql") {
			const query = String(body.query);
			const result = this.graphql(query, body.variables as ObjectValue);
			if (
				this.dropLandingReply &&
				result.data &&
				/^mutation[\s\S]+(?:enablePullRequestAutoMerge|mergePullRequest)\(/.test(query)
			) {
				this.dropLandingReply = false;
				return json(502, {});
			}
			return json(200, result);
		}
		if (url.pathname === "/repos/example/project/issues/7/labels" && method === "POST") {
			if (!this.viewerCanLabel) return json(403, { message: "Must have triage access" });
			for (const name of body.labels as string[]) this.label(name);
			this.writes.push(`add ${(body.labels as string[]).join(",")}`);
			return json(
				200,
				this.labels.map((name) => ({ name })),
			);
		}
		const removed = /^\/repos\/example\/project\/issues\/7\/labels\/(.+)$/.exec(url.pathname);
		if (removed && method === "DELETE") {
			const name = decodeURIComponent(removed[1]);
			this.writes.push(`remove ${name}`);
			if (!this.labels.includes(name)) return json(404, { message: "Label does not exist" });
			this.labels = this.labels.filter((label) => label !== name);
			return json(200, []);
		}
		if (url.pathname === "/repos/example/project/branches/main") return json(200, { protection: {} });
		if (url.pathname === "/repos/example/project/activity") return json(200, this.pushes);
		if (url.pathname === "/repos/example/project/actions/runs" && url.searchParams.get("head_sha") === this.head)
			return json(200, { total_count: this.runs.length, workflow_runs: this.runs });
		const compared = /^\/repos\/example\/project\/compare\/main\.\.\.(\w+)$/.exec(url.pathname);
		const routed = compared?.[1] === this.head ? undefined : await this.git?.(url, init);
		if (routed) return routed;
		// Without a repository, every commit is an ordinary one, merging nothing.
		const read = /^\/repos\/example\/project\/git\/commits\/(\w+)$/.exec(url.pathname);
		if (read) return json(200, { sha: read[1], tree: { sha: "0".repeat(40) }, parents: [{ sha: FORK }] });
		if (compared && new Headers(init.headers).get("Accept") === "application/vnd.github.diff")
			return this.unrenderable.has(compared[1]!)
				? json(406, { message: "diff too large" })
				: new Response(this.diffs[compared[1]!] ?? compared[1]);
		if (compared) {
			const files = this.files.map((filename) => ({ filename }));
			// Only `quest merge`'s own check of the head against the base, which asks for one commit.
			if (compared[1] === this.head && url.search === "?per_page=1") {
				this.comparisons.push(`${url.pathname}${url.search}`);
				this.afterCompare?.();
			}
			return json(200, {
				status: compared[1] === this.head ? this.comparison : "ahead",
				base_commit: { sha: this.base },
				merge_base_commit: { sha: FORK },
				files,
			});
		}
		const asked = /^\/repos\/example\/project\/collaborators\/([^/]+)\/permission$/.exec(url.pathname)?.[1];
		if (asked && this.forbidden.has(asked)) return json(403, { message: "Must have push access" });
		if (url.pathname === "/repos/example/project/collaborators/maintainer/permission")
			return json(200, { permission: "write" });
		if (url.pathname === "/repos/example/project/rules/branches/main") {
			const checks = this.required.map((context) => ({ context }));
			return json(200, [
				...(checks.length
					? [{ type: "required_status_checks", parameters: { required_status_checks: checks } }]
					: []),
				...this.rules,
			]);
		}
		if (url.pathname === "/repos/example/project/pulls/7" && method === "GET")
			return json(200, {
				number: 7,
				body: this.body,
				user: { login: this.author.login, type: this.author.login.endsWith("[bot]") ? "Bot" : "User" },
				author_association: this.author.association,
				base: { ref: this.baseRef, repo: { id: 1 } },
				head: { sha: this.head, repo: this.headDeleted ? null : { id: this.fork ? 2 : 1 } },
			});
		if (url.pathname === "/repos/example/project/pulls/7" && method === "PATCH") {
			this.body = String(body.body);
			this.writes.push("edit body");
			return json(200, {});
		}
		return json(404, { message: `no route for ${method} ${url.pathname}` });
	}

	private graphql(query: string, variables: ObjectValue): ObjectValue {
		if (query.startsWith("mutation")) {
			const name = /\{\s*(\w+)\(/.exec(query)![1];
			if (variables.id !== "PR_7") throw new Error("mutation on the wrong PR");
			const method = variables.method ?? /mergeMethod: (\w+)/.exec(query)?.[1];
			const body = variables.body ? ` ${String(variables.body)}` : "";
			this.writes.push([name, variables.sha, method].filter(Boolean).join(" ") + body);
			if (variables.sha !== undefined && variables.sha !== this.head)
				return { errors: [{ message: "Head ref has moved" }] };
			if (name === "markPullRequestReadyForReview") this.draft = false;
			if (name === "mergePullRequest") this.state = "MERGED";
			if (name === "enablePullRequestAutoMerge") {
				const reason = this.beforeAutoMerge?.();
				if (reason) return { errors: [{ message: reason }] };
				// Like GitHub, enabling it again keeps the existing request and its commit body.
				this.autoMerge ??= { enabledAt: "2026-10-21T12:00:00Z", commitBody: variables.body ?? null };
				this.event("AutoMergeEnabledEvent");
				this.afterAutoMerge?.();
			}
			if (name === "disablePullRequestAutoMerge") this.autoMerge = null;
			if (name === "enqueuePullRequest") {
				const error = this.beforeEnqueue?.();
				if (error) return { errors: [error] };
				this.queueEntry = this.entry();
			}
			return { data: { [name]: { pullRequest: this.landing(), mergeQueueEntry: this.queueEntry } } };
		}
		if (query.includes("query ReviewTiers"))
			return {
				data: {
					repository: {
						pullRequest: {
							commits: {
								pageInfo: { hasPreviousPage: false, startCursor: null },
								nodes: Object.entries(this.statuses).map(([oid, context]) => ({
									commit: { oid, status: { context } },
								})),
							},
						},
					},
				},
			};
		if (query.includes("query BaseRisk")) {
			if (variables.expression !== "refs/heads/main:RISK.md") throw new Error("read RISK.md off another ref");
			const risk = this.risk;
			const found = risk === null ? null : { oid: blobId(risk), text: risk, isBinary: false, isTruncated: false };
			return { data: { repository: { object: found } } };
		}
		if (query.includes("query ReviewStatus")) {
			const status = this.statuses[String(variables.sha)];
			return {
				data: {
					repository: { object: { status: status === undefined ? null : { context: status } } },
				},
			};
		}
		if (query.includes("p7: pullRequest(number: 7)")) {
			const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
			return {
				data: {
					repository: {
						p7: {
							headRefOid: this.head,
							commits: { nodes: [{ commit: { oid: this.head, committedDate: this.committed } }] },
							reviews: empty,
							reviewThreads: empty,
							comments: empty,
							...this.activity,
						},
					},
				},
			};
		}
		if (query.includes("node(id: $id)")) {
			if (query.includes("headRefOid merged")) this.confirmations++;
			return { data: { node: this.landing() } };
		}
		if (query.includes("statusCheckRollup"))
			return {
				data: {
					repository: {
						object: {
							statusCheckRollup: {
								contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: this.checks },
							},
						},
					},
				},
			};
		this.reads++;
		const read = this.read();
		this.afterRead?.();
		return read;
	}

	private read(): ObjectValue {
		return {
			data: {
				repository: {
					pullRequest: {
						id: "PR_7",
						url: URL_,
						state: this.state,
						isDraft: this.draft,
						body: this.body,
						isCrossRepository: this.fork,
						viewerDidAuthor: this.viewerDidAuthor,
						viewerCanLabel: this.viewerCanLabel,
						updatedAt: new Date(this.clock).toISOString(),
						baseRefName: this.baseRef,
						baseRefOid: this.base,
						headRefName: "quest/m0/example",
						headRefOid: this.head,
						mergeStateStatus: this.mergeState,
						reviewDecision: this.reviewDecision,
						isMergeQueueEnabled: this.queue,
						isInMergeQueue: this.queueEntry !== null,
						autoMergeRequest: this.autoMerge,
						mergeQueueEntry: this.queueEntry,
						labels: { nodes: this.labels.map((name) => ({ name })) },
						timelineItems: { nodes: this.events.slice(-100) },
					},
				},
			},
		};
	}

	private landing(): ObjectValue {
		return {
			headRefOid: this.head,
			headRefName: "quest/m0/example",
			headRepository: { nameWithOwner: "example/project" },
			merged: this.state === "MERGED",
			autoMergeRequest: this.autoMerge,
			mergeQueueEntry: this.queueEntry,
		};
	}

	entry(): ObjectValue {
		return { headCommit: { oid: MERGE_GROUP }, pullRequest: { headRefOid: this.head } };
	}
}

/** The refusal a promise rejects with. */
async function refused(work: Promise<unknown>): Promise<string> {
	const error = await work.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(Refusal);
	return (error as Refusal).message;
}

describe("taking a PR", () => {
	test("a fork author who cannot label can iterate and mark a draft ready without a token", async () => {
		const pull = new FakePull();
		pull.fork = true;
		pull.viewerDidAuthor = true;
		pull.viewerCanLabel = false;
		pull.draft = true;
		pull.body = "## Waiting\n\n- Maintainer: pick one.";
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		try {
			let stdout = "";
			let stderr = "";
			const out: Output = { stdout: (text) => void (stdout += text), stderr: (text) => void (stderr += text) };
			expect(await main(["iterate", URL_], out)).toBe(0);
			expect(stdout).toBe("");
			expect(stderr).toContain("continuing without a hold");
			expect(pull.writes).toEqual([]);

			// A maintainer's hold still blocks both operations, including a hold taken after iterate.
			pull.label("quest:active");
			expect(await main(["iterate", URL_], out)).toBe(3);
			expect(await main(["ready", URL_], out)).toBe(3);
			expect(pull.writes).toEqual([]);
			pull.labels = [];

			// The session clears Waiting during its normal PR body edit once the decisions are settled.
			expect(await main(["pr", "edit", URL_, "--body", "Summary."], out)).toBe(0);
			expect(await main(["ready", URL_], out)).toBe(0);
			expect(pull.draft).toBe(false);
			expect(pull.body).toBe("Summary.");
			expect(pull.writes).toEqual(["edit body", "markPullRequestReadyForReview"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("a fork author's no-label path still checks the PR state, starter, and supplied token", async () => {
		const pull = new FakePull();
		pull.fork = true;
		pull.viewerDidAuthor = true;
		pull.viewerCanLabel = false;
		pull.state = "CLOSED";
		expect(await refused(take(PR, null, pull.deps()))).toContain("is closed");
		pull.state = "OPEN";
		pull.draft = true;
		expect(await refused(take(PR, null, pull.deps()))).toContain("its starter still holds");
		expect(await refused(take(PR, "other-token", pull.deps()))).toContain("is not an event");
		expect(pull.writes).toEqual([]);
	});

	test.each([
		{ fork: true, viewerDidAuthor: false },
		{ fork: false, viewerDidAuthor: true },
	])("a viewer without label access cannot skip the hold on other PRs (%j)", async (viewer) => {
		const pull = Object.assign(new FakePull(), viewer, { viewerCanLabel: false });
		await expect(take(PR, null, pull.deps())).rejects.toThrow("Must have triage access");
	});

	test("labels it quest:active and prints the event that added the label as the token", async () => {
		const pull = new FakePull();
		const hold = await take(PR, null, pull.deps());
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test("refuses a draft its starter still holds, and takes one handed back", async () => {
		const pull = new FakePull();
		pull.draft = true;
		expect(await refused(take(PR, null, pull.deps()))).toContain("its starter still holds");
		expect(pull.writes).toEqual([]);

		pull.body = "Summary.\r\n\r\n## Waiting\r\n\r\n1. Pick one.\r\n";
		expect((await take(PR, null, pull.deps()))?.label).toBe("quest:active");
	});

	test("refuses a merged or closed PR", async () => {
		for (const state of ["MERGED", "CLOSED"]) {
			const pull = new FakePull();
			pull.state = state;
			expect(await refused(take(PR, null, pull.deps()))).toContain(
				`is ${state.toLowerCase()}; a push now would bring its branch back`,
			);
			expect(pull.writes).toEqual([]);
		}
	});

	test("refuses a second session without handing it the holder's token", async () => {
		const pull = new FakePull();
		const first = await take(PR, null, pull.deps());
		const message = await refused(take(PR, null, pull.deps()));
		expect(message).toContain("held by quest:active, added just now, so stop and report it");
		expect(message).not.toContain(first!.token);
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test("keeps the hold its token names", async () => {
		const pull = new FakePull();
		const hold = await take(PR, null, pull.deps());
		expect(await take(PR, hold!.token, pull.deps())).toEqual(hold);
		expect(pull.writes).toEqual(["add quest:active"]);
	});

	test("refuses a token naming a label that holds nothing", async () => {
		const pull = new FakePull();
		const token = pull.label("quest:ready")!;
		expect(await refused(take(PR, token, pull.deps()))).toContain("quest:ready is off");
		expect(pull.writes).toEqual([]);
	});

	test("refuses a token once another session holds the label", async () => {
		const pull = new FakePull();
		const stale = await take(PR, null, pull.deps());
		pull.labels = [];
		const current = await take(PR, null, pull.deps());
		expect(await refused(take(PR, stale!.token, pull.deps()))).toContain(
			`quest:active was added to ${URL_} again after ${stale!.token}`,
		);
		expect(await refused(take(PR, "LabeledEvent_99", pull.deps()))).toContain("is not an event");
		expect(pull.labels).toEqual(["quest:active"]);
		expect(current?.token).toBe("LabeledEvent_2");
	});
});

describe("ready", () => {
	test("drops the Waiting section and marks the draft ready, keeping the hold", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. Pick one.\n\n## Validation\n\nTests pass.";
		const hold = await take(PR, null, pull.deps());
		expect(await finish(PR, hold!.token, pull.deps())).toEqual(hold);
		expect(pull.body).toBe("Summary.\n\n## Validation\n\nTests pass.");
		expect(pull.draft).toBe(false);
		expect(pull.labels).toEqual(["quest:active"]);
		expect(pull.writes.slice(-2)).toEqual(["edit body", "markPullRequestReadyForReview"]);
	});

	test("without a token, marks a draft ready and leaves its body, while no session holds it", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. Pick one.";
		expect(await finish(PR, null, pull.deps())).toBeNull();
		expect(pull.draft).toBe(false);
		expect(pull.body).toBe("Summary.\n\n## Waiting\n\n1. Pick one.");
		expect(pull.writes).toEqual(["markPullRequestReadyForReview"]);
	});

	test("without a token, refuses while a session holds it", async () => {
		const pull = new FakePull();
		await take(PR, null, pull.deps());
		pull.draft = true;
		const writes = pull.writes.length;
		expect(await refused(finish(PR, null, pull.deps()))).toContain("is held by quest:active");
		expect(pull.draft).toBe(true);
		expect(pull.writes).toHaveLength(writes);
	});
});

describe("merge --land", () => {
	test.each(["CLEAN", "BLOCKED", "UNKNOWN"])("refuses auto-merge off (%s)", async (state) => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = state;
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()))).toContain(
			"CONTRIBUTING.md or AGENTS.md",
		);
		expect(pull.writes).toEqual([]);
		expect(pull.state).toBe("OPEN");
	});

	test.each([false, true])("refuses a head whose latest run of any check failed (queue: %s)", async (queue) => {
		const pull = new FakePull();
		pull.queue = queue;
		const run = (databaseId: number, name: string, status: string, conclusion: string | null) => ({
			__typename: "CheckRun",
			databaseId,
			name,
			status,
			conclusion,
			detailsUrl: `https://ci.example/${databaseId}`,
			checkSuite: { app: { databaseId: 15368 } },
		});
		// The own queue's check reports a dropped pick, not the head, so it never blocks a requeue.
		pull.checks = [
			run(1, "Check", "COMPLETED", "FAILURE"),
			run(2, "Lint", "IN_PROGRESS", null),
			run(4, "quest queue", "COMPLETED", "FAILURE"),
		];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head ${HEAD} failed a check: Check (https://ci.example/1)`,
		);
		expect(pull.writes).toEqual([]);
		// A rerun that passed supersedes the failure; a pending check does not block.
		pull.checks.push(run(3, "Check", "COMPLETED", "SUCCESS"));
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);
	});

	test("lands past a cancelled check once a newer run of its workflow exists, as on kixelated/token-max#78", async () => {
		const pull = new FakePull();
		const run = (databaseId: number, name: string, conclusion: string, suite: number) => ({
			__typename: "CheckRun",
			databaseId,
			name,
			status: "COMPLETED",
			conclusion,
			detailsUrl: `https://ci.example/${databaseId}`,
			checkSuite: { databaseId: suite, app: { databaseId: 15368 } },
		});
		pull.checks = [run(1, "Tests (${{ matrix.os }})", "CANCELLED", 10), run(2, "Tests (macos-15)", "SUCCESS", 20)];
		pull.runs = [{ id: 1, workflow_id: 7, check_suite_id: 10, run_started_at: "2026-11-12T23:42:53Z" }];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			"Tests (${{ matrix.os }})",
		);
		expect(pull.writes).toEqual([]);
		pull.runs.push({ id: 2, workflow_id: 7, check_suite_id: 20, run_started_at: "2026-11-12T23:42:56Z" });
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);
	});

	test("refuses a head an unanswered online finding or a newer maintainer decision holds", async () => {
		const pull = new FakePull();
		const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
		const decision = `${URL_}#issuecomment-9`;
		pull.activity = {
			comments: {
				...empty,
				nodes: [
					{
						author: { __typename: "User", login: "maintainer" },
						authorAssociation: "OWNER",
						body: "Maintainer decision: add the timeout.",
						createdAt: "2026-10-21T11:30:00Z",
						url: decision,
					},
				],
			},
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head ${HEAD} is held by decision by maintainer: Maintainer decision: add the timeout. (${decision})`,
		);
		expect(pull.writes).toEqual([]);
		// A head committed after it may apply it.
		pull.committed = "2026-10-21T11:45:00Z";
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);
	});

	test("an online finding holds the head only when its reviewer posts a check the base requires", async () => {
		const pull = new FakePull();
		const finding = `${URL_}#pullrequestreview-1`;
		pull.activity = {
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: finding,
						author: { __typename: "Bot", login: "rabbit" },
						body: "[P2] Rename the handle",
						submittedAt: "2026-10-21T11:30:00Z",
						commit: { oid: HEAD },
					},
				],
			},
		};
		const status = (login: string) => ({
			__typename: "StatusContext",
			context: "Rabbit",
			state: "SUCCESS",
			createdAt: "2026-10-21T11:31:00Z",
			isRequired: true,
			creator: { __typename: "Bot", login },
		});
		// Another app posts the check the base requires: the reviewer is optional, and its finding a suggestion.
		pull.required = ["Rabbit"];
		pull.checks = [status("ci")];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);

		const required = new FakePull();
		required.activity = pull.activity;
		required.required = ["Rabbit"];
		required.checks = [status("rabbit")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, required.deps()))).toContain(
			`head ${HEAD} is held by finding by rabbit[bot]: rename the handle (${finding})`,
		);
		expect(required.writes).toEqual([]);

		// A named reviewer is required by the account it posts under: a bot's holds, a person's never does.
		const named = (author: ObjectValue) => ({
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: finding,
						author,
						authorAssociation: "OWNER",
						body: "Automated review by Claude\n\n[P2] Rename the handle",
						submittedAt: "2026-10-21T11:30:00Z",
						commit: { oid: HEAD },
					},
				],
			},
		});
		const viaBot = new FakePull();
		viaBot.activity = named({ __typename: "Bot", login: "rabbit" });
		viaBot.required = ["Rabbit"];
		viaBot.checks = [status("rabbit")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, viaBot.deps()))).toContain(
			"finding by Claude: rename the handle",
		);
		const viaPerson = new FakePull();
		viaPerson.activity = named({ __typename: "User", login: "maintainer" });
		viaPerson.required = ["Rabbit"];
		viaPerson.checks = [{ ...status("maintainer"), creator: { __typename: "User", login: "maintainer" } }];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, viaPerson.deps());
		expect(viaPerson.writes).not.toEqual([]);
	});

	test("rechecks signals right before a direct merge", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
		pull.afterCompare = () => {
			pull.activity = {
				comments: {
					...empty,
					nodes: [
						{
							author: { __typename: "User", login: "maintainer" },
							authorAssociation: "OWNER",
							body: "Maintainer decision: late.",
							createdAt: "2026-10-21T11:30:00Z",
							url: `${URL_}#issuecomment-9`,
						},
					],
				},
			};
		};
		expect(
			await refused(land(PR, { sha: HEAD, method: "merge", direct: true, check: clean }, pull.deps())),
		).toContain("Maintainer decision: late.");
		expect(pull.writes).toEqual([]);
	});

	test.each([
		["a merge queue", (pull: FakePull) => (pull.queue = true)],
		["the quest land gate", (pull: FakePull) => (pull.required = ["quest land"])],
	])("rechecks signals after the quest check before queueing on %s", async (_, gate) => {
		const pull = new FakePull();
		gate(pull);
		const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
		// A decision posted while the quest check fetched and read the head.
		const check = async () => {
			pull.activity = {
				comments: {
					...empty,
					nodes: [
						{
							author: { __typename: "User", login: "maintainer" },
							authorAssociation: "OWNER",
							body: "Maintainer decision: during the check.",
							createdAt: "2026-10-21T11:30:00Z",
							url: `${URL_}#issuecomment-10`,
						},
					],
				},
			};
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check }, pull.deps()))).toContain(
			"Maintainer decision: during the check.",
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses when the token cannot see the auto-merge setting", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = null;
		pull.mergeState = "CLEAN";
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()))).toContain(
			"not visible to this token",
		);
		expect(pull.writes).toEqual([]);
	});

	test("takes no label, and refuses while a session holds the PR", async () => {
		const pull = new FakePull();
		const { token } = (await take(PR, null, pull.deps()))!;
		const message = await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()));
		expect(message).toContain("held by quest:active, added just now");
		expect(message).not.toContain(token);
		await release(PR, token, pull.deps());
		pull.label("quest:active");
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			"held by quest:active",
		);
		pull.labels = ["quest:merge"];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		expect(pull.labels).toEqual(["quest:merge"]);
	});

	test.each([false, true])("refuses a PR retargeted while its policy was read (gated: %s)", async (gated) => {
		const pull = new FakePull();
		pull.required = gated ? ["quest land"] : [];
		pull.afterRead = () => {
			pull.afterRead = undefined;
			pull.baseRef = "release";
		};
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()))).toContain(
			"retargeted from main to release",
		);
		expect(pull.writes).toEqual([]);
	});

	test("passes the PR body's issue closures to the landing check and refuses its findings", async () => {
		const pull = new FakePull();
		pull.body = [
			"CLoSeS: #7, resolving the first issue.",
			"Fixed other/project#8 and resolves https://github.com/example/project/issues/9/.",
			"Closes [this issue][tracked].",
			"",
			"[tracked]: https://github.com/example/project/issues/10",
			"",
			"`Fixes #11`",
			"",
			"<!-- Resolves #12 -->",
			"",
			"~~~",
			"Fixes #13",
			"~~~",
		].join("\n");
		const check = async ({ closing }: { closing: ReadonlySet<string> }) => {
			expect(closing).toEqual(
				new Set(["example/project#7", "other/project#8", "example/project#9", "example/project#10"]),
			);
			return [{ path: "quest/m0/one.md", line: null, message: "the issue's quest survives" }];
		};
		expect(await refused(land(PR, { sha: HEAD, check }, pull.deps()))).toContain("the issue's quest survives");
		expect(pull.writes).toEqual([]);
	});

	test("recognizes a formatted closing keyword with no plain keyword in the body", async () => {
		const pull = new FakePull();
		pull.body = "**Closes** #7";
		const check = async ({ closing }: { closing: ReadonlySet<string> }) => {
			expect(closing).toEqual(new Set(["example/project#7"]));
			return [];
		};
		await land(PR, { sha: HEAD, check }, pull.deps());
	});

	test.each(["keywords", "base"])("refuses changed closing inputs before queueing: %s", async (change) => {
		const pull = new FakePull();
		pull.queue = true;
		const check = async () => {
			if (change === "keywords") pull.body = "Closes #7";
			else pull.base = FORK;
			return [];
		};
		if (change === "base") pull.body = "Closes #7";
		expect(await refused(land(PR, { sha: HEAD, check }, pull.deps()))).toContain("Land it again");
		expect(pull.writes).toEqual([]);
	});

	test("refuses a merged PR or a draft its starter still holds", async () => {
		const pull = new FakePull();
		pull.draft = true;
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			"its starter still holds",
		);
		pull.state = "MERGED";
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			"is merged",
		);
		expect(pull.writes).toEqual([]);
	});

	test("leaves a merge queue to decide, even with auto-merge off", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.queue = true;
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
	});

	test.each(["CLEAN", "HAS_HOOKS", "UNSTABLE", "BEHIND", "DIRTY"])(
		"enqueues a %s head on a queue base without comparing it to the base",
		async (state) => {
			const pull = new FakePull();
			pull.queue = true;
			pull.mergeState = state;
			pull.comparison = "diverged";
			const warnings: string[] = [];
			await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps(warnings));
			expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
			expect(pull.queueEntry).not.toBeNull();
			expect(pull.comparisons).toEqual([]);
			expect(warnings).toEqual([]);
		},
	);

	test("arms auto-merge bound to the head while a queue base's required checks are pending", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "BLOCKED";
		expect(await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps())).toEqual({
			head: HEAD,
			outcome: "armed",
		});
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test.each([true, false])("checks the armed head against branch activity (known: %s)", async (known) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", commitBody: null };
		const old = "c".repeat(40);
		pull.pushes = [
			{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:45:00Z" },
			...(known ? [{ activity_type: "push", after: old, timestamp: "2026-10-21T11:00:00Z" }] : []),
		];
		const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
		expect(refusal).toContain(known ? old : "cannot verify");
		expect(refusal).toContain("disarm auto-merge");
		expect(pull.writes).toEqual([]);
	});

	test.each(["BLOCKED", "CLEAN"])("picks a %s head with a verified existing auto-merge request", async (state) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = state;
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", commitBody: null };
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		const ready = state === "CLEAN";
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({
			head: HEAD,
			outcome: ready ? "queued" : "armed",
		});
		expect(pull.writes).toEqual(ready ? [`enqueuePullRequest ${HEAD}`] : []);
	});

	test.each([false, true])("reports the queue entry created by auto-merge (lost response: %s)", async (lost) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.dropLandingReply = lost;
		pull.afterAutoMerge = () => {
			pull.queueEntry = pull.entry();
			pull.autoMerge = null;
		};
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({ head: HEAD, outcome: "queued" });
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		expect(pull.confirmations).toBe(lost ? 1 : 0);
	});

	test("enqueues the head directly when its final snapshot changed from UNKNOWN to CLEAN", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "UNKNOWN";
		const check = async () => {
			pull.mergeState = "CLEAN";
			return [];
		};
		expect(await land(PR, { sha: HEAD, check }, pull.deps())).toEqual({ head: HEAD, outcome: "queued" });
		expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
		expect(pull.confirmations).toBe(0);
	});

	test("enqueues an UNKNOWN head GitHub finds clean when arming auto-merge", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "UNKNOWN";
		pull.beforeAutoMerge = () => "Pull request is in clean status";
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`, `enqueuePullRequest ${HEAD}`]);
	});

	test("fails when GitHub refuses to enqueue the head, saying to fix the PR", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "DIRTY";
		pull.beforeEnqueue = () => ({ message: "Pull request is not mergeable", type: "UNPROCESSABLE" });
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toBe(
			`${URL_}: GitHub refused to enqueue ${HEAD} (GitHub GraphQL error: Pull request is not mergeable); fix the PR, for example with /quest-iterate, and land it again`,
		);
		expect(pull.queueEntry).toBeNull();
	});

	test.each([false, true])("reports an already queued head (queued before final read: %s)", async (already) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		const entry = pull.entry();
		if (already) pull.queueEntry = entry;
		pull.beforeEnqueue = () => {
			pull.queueEntry = entry;
			return { message: "Pull request is already queued" };
		};
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({ head: HEAD, outcome: "queued" });
		expect(pull.writes).toEqual(already ? [] : [`enqueuePullRequest ${HEAD}`]);
	});

	test("refuses when the head moved before GitHub refused to enqueue it", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		pull.beforeEnqueue = () => {
			pull.head = "c".repeat(40);
			return { message: "Head ref has moved" };
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head moved to ${"c".repeat(40)}`,
		);
	});

	test("passes on an enqueue error that faults the token rather than the PR", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		pull.beforeEnqueue = () => ({ message: "Resource not accessible by integration", type: "FORBIDDEN" });
		const error = await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()).catch(
			(caught: unknown) => caught,
		);
		expect(error).not.toBeInstanceOf(Refusal);
		expect(error).toMatchObject({ message: "GitHub GraphQL error: Resource not accessible by integration" });
	});

	test("--direct explicitly permits a clean merge with auto-merge off", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = "CLEAN";
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		try {
			let stdout = "";
			expect(
				await main(["merge", URL_, "--land", HEAD, "--direct"], {
					stdout: (text) => void (stdout += text),
					stderr: () => undefined,
				}),
			).toBe(0);
			expect(pull.writes).toEqual([`mergePullRequest ${HEAD} MERGE`]);
			expect(stdout).toBe(`merged ${HEAD}\n`);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("reports the merge after GitHub confirms a lost direct merge response", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.dropLandingReply = true;
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({ head: HEAD, outcome: "merged" });
		expect(pull.writes).toEqual([`mergePullRequest ${HEAD} MERGE`]);
		expect(pull.confirmations).toBe(1);
	});

	test.each(["UNKNOWN", "BLOCKED"])("--direct merges at once in %s with auto-merge off", async (state) => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = state;
		await land(PR, { sha: HEAD, method: "squash", direct: true, check: clean }, pull.deps());
		expect(pull.writes).toEqual([`mergePullRequest ${HEAD} SQUASH`]);
	});

	test.each(["behind", "diverged"])(
		"refuses a stale ungated head (%s), then accepts it after a base merge",
		async (status) => {
			const pull = new FakePull();
			pull.comparison = status;
			const refusal = await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()));
			expect(refusal).toContain(`head ${HEAD} does not contain main at ${BASE}`);
			expect(pull.writes).toEqual([]);
			pull.head = "c".repeat(40);
			pull.comparison = "ahead";
			await land(PR, { sha: pull.head, method: "squash", check: clean }, pull.deps());
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${pull.head} SQUASH`);
		},
	);

	test("accepts a head identical to the current base", async () => {
		const pull = new FakePull();
		pull.comparison = "identical";
		pull.base = HEAD;
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
	});

	test("enables auto-merge with a merge commit by default, bound to the head", async () => {
		const pull = new FakePull();
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		expect(pull.labels).toEqual([]);
	});

	test("merges at once when nothing is left to wait for, with --squash or --rebase", async () => {
		for (const method of ["squash", "rebase"] as const) {
			const pull = new FakePull();
			pull.mergeState = "CLEAN";
			await land(PR, { sha: HEAD, method: method, check: clean }, pull.deps());
			expect(pull.writes.at(-1)).toBe(`mergePullRequest ${HEAD} ${method.toUpperCase()}`);
		}
	});

	describe("picks the repository's merge method", () => {
		const allowing = (...methods: string[]) => {
			const pull = new FakePull();
			pull.methods = {
				allow_merge_commit: methods.includes("merge"),
				allow_squash_merge: methods.includes("squash"),
				allow_rebase_merge: methods.includes("rebase"),
			};
			return pull;
		};

		test("uses the only method allowed without a flag", async () => {
			for (const method of ["squash", "rebase"]) {
				const pull = allowing(method);
				await land(PR, { sha: HEAD, check: clean }, pull.deps());
				expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} ${method.toUpperCase()}`);
			}
		});

		test("keeps a merge commit by default while one is allowed", async () => {
			const pull = allowing("merge", "squash");
			await land(PR, { sha: HEAD, check: clean }, pull.deps());
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		});

		test("also applies with --direct", async () => {
			const pull = allowing("squash");
			pull.allowAutoMerge = false;
			pull.mergeState = "CLEAN";
			await land(PR, { sha: HEAD, direct: true, check: clean }, pull.deps());
			expect(pull.writes).toEqual([`mergePullRequest ${HEAD} SQUASH`]);
		});

		test("refuses a named method the repository disallows, or a choice it leaves open", async () => {
			const cases: [string[], "merge" | "squash" | "rebase" | undefined, string][] = [
				[["squash"], "merge", "does not allow merge commits; it allows squash merges"],
				[["merge", "squash"], "rebase", "does not allow rebase merges; it allows merge commits, squash merges"],
				[["squash", "rebase"], undefined, "pass --squash or --rebase"],
				[[], undefined, "allows no merge method"],
			];
			for (const [methods, named, refusal] of cases) {
				const pull = allowing(...methods);
				expect(await refused(land(PR, { sha: HEAD, method: named, check: clean }, pull.deps()))).toContain(
					refusal,
				);
				expect(pull.writes).toEqual([]);
			}
		});

		test("leaves a gated base or a merge queue to its own method", async () => {
			// The gate's auto-merge only signals the queue: squash where allowed, else a method the base allows.
			// A base's rulesets narrow the methods its repository allows.
			for (const [methods, ruled, signal] of [
				[["merge", "squash"], null, "SQUASH"],
				[["merge"], null, "MERGE"],
				[["merge", "squash", "rebase"], ["rebase", "merge"], "MERGE"],
			] as const) {
				const gated = allowing(...methods);
				gated.required = ["quest land"];
				if (ruled) gated.rules = [{ type: "pull_request", parameters: { allowed_merge_methods: [...ruled] } }];
				await land(PR, { sha: HEAD, check: clean }, gated.deps());
				expect(gated.writes.at(-1)).toBe(
					`enablePullRequestAutoMerge ${HEAD} ${signal} Quest-Land-Head: ${HEAD}`,
				);
			}
			const refusing = allowing("merge", "squash");
			refusing.required = ["quest land"];
			refusing.rules = [{ type: "pull_request", parameters: { allowed_merge_methods: ["merge"] } }];
			expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, refusing.deps()))).toContain(
				"cannot land with squash merges on main, by its repository settings or rulesets",
			);
			refusing.rules.push({ type: "pull_request", parameters: { allowed_merge_methods: ["squash"] } });
			expect(await refused(land(PR, { sha: HEAD, check: clean }, refusing.deps()))).toContain(
				"has no merge method its repository and main's rulesets both allow",
			);
			expect(refusing.writes).toEqual([]);

			const queued = allowing("squash");
			queued.queue = true;
			const warnings: string[] = [];
			await land(PR, { sha: HEAD, check: clean }, queued.deps(warnings));
			expect(queued.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
			expect(warnings).toEqual([]);
		});
	});

	test("warns that a merge queue applies its own method", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.queue = true;
		const warnings: string[] = [];
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps(warnings));
		expect(pull.writes.at(-1)).toBe(`enqueuePullRequest ${HEAD}`);
		expect(warnings).toEqual([`${URL_} lands through a merge queue, which applies its own merge method`]);
	});

	test("queues a gated base's PR for quest land: auto-merge pinning the head", async () => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		pull.allowAutoMerge = false; // The host-gated path does not use the ungated pre-check.
		pull.comparison = "diverged";
		const warnings: string[] = [];
		expect(await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps(warnings))).toEqual({
			head: HEAD,
			outcome: "armed",
		});
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE Quest-Land-Head: ${HEAD}`]);
		expect(warnings).toEqual([`${URL_} lands through quest land, which applies its own merge method`]);
		expect(pull.comparisons).toEqual([]);
	});

	test("refuses a gated PR already auto-merging on an older pin", async () => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		const old = "0".repeat(40);
		pull.autoMerge = { enabledAt: "2026-10-20T12:00:00Z", commitBody: `Quest-Land-Head: ${old}` };
		const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
		expect(refusal).toContain(old);
		expect(refusal).toContain("disarm auto-merge");
		expect(pull.writes).toEqual([]);
	});

	test("refuses an unpinned request on the Quest queue even when its head is known", async () => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", commitBody: "" };
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
		expect(refusal).toContain("lacks the Quest queue pin");
		expect(refusal).toContain("disarm auto-merge");
		expect(pull.writes).toEqual([]);
	});

	test.each(["CLEAN", "HAS_HOOKS", "UNSTABLE"])(
		"rereads an UNKNOWN state once after a clean refusal, then merges %s at the same head",
		async (state) => {
			const pull = new FakePull();
			pull.mergeState = "UNKNOWN";
			pull.beforeAutoMerge = () => {
				pull.mergeState = state;
				return "Pull request is in clean status";
			};
			await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
			expect(pull.writes).toEqual([
				`enablePullRequestAutoMerge ${HEAD} SQUASH`,
				`mergePullRequest ${HEAD} SQUASH`,
			]);
			expect(pull.reads).toBe(3); // The first read, the reread before landing, then one after refusal.
			expect(pull.state).toBe("MERGED");
		},
	);

	test("keeps UNKNOWN on auto-merge when GitHub accepts it", async () => {
		const pull = new FakePull();
		pull.mergeState = "UNKNOWN";
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		expect(pull.reads).toBe(2);
		expect(pull.state).toBe("OPEN");
	});

	test.each(["Pull request is in clean status", "Auto merge is not allowed for this repository"])(
		"preserves a refused UNKNOWN auto-merge: %s",
		async (reason) => {
			const pull = new FakePull();
			pull.mergeState = "UNKNOWN";
			pull.beforeAutoMerge = () => reason;
			await expect(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps())).rejects.toThrow(reason);
			expect(pull.reads).toBe(reason.includes("clean status") ? 3 : 2);
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		},
	);

	test.each(["head", "hold", "base", "gate", "queue"])(
		"does not merge after the clean refusal changes its %s",
		async (change) => {
			const pull = new FakePull();
			pull.mergeState = "UNKNOWN";
			pull.beforeAutoMerge = () => {
				pull.mergeState = "CLEAN";
				if (change === "head") pull.head = "b".repeat(40);
				if (change === "hold") pull.label("quest:active");
				if (change === "base") pull.baseRef = "release";
				if (change === "gate") pull.required = ["quest land"];
				if (change === "queue") pull.queue = true;
				return "Pull request is in clean status";
			};
			await expect(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps())).rejects.toThrow();
			expect(pull.state).toBe("OPEN");
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		},
	);

	test("refuses a head that moved", async () => {
		const pull = new FakePull();
		pull.head = "b".repeat(40);
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head moved to ${"b".repeat(40)}`,
		);
		expect(pull.writes).toEqual([]);
	});
});

describe("release", () => {
	test("removes the label its token holds", async () => {
		const pull = new FakePull();
		const { token } = (await take(PR, null, pull.deps()))!;
		expect(await release(PR, token, pull.deps())).toEqual({ label: "quest:active", token });
		expect(pull.labels).toEqual([]);
	});

	test("refuses a stale token and treats a label already off as released", async () => {
		const pull = new FakePull();
		const stale = (await take(PR, null, pull.deps()))!;
		pull.labels = [];
		const warnings: string[] = [];
		expect((await release(PR, stale.token, pull.deps(warnings))).label).toBe("quest:active");
		expect(warnings).toEqual([`quest:active is already off ${URL_}`]);

		await take(PR, null, pull.deps());
		expect(await refused(release(PR, stale.token, pull.deps()))).toContain("another session holds it");
		expect(pull.labels).toEqual(["quest:active"]);
	});
});

test("drops each Waiting section up to the next heading, whatever its line endings or closing hashes", () => {
	expect(withoutHandBack("Summary.\n\n## Waiting\n\n- Maintainer: pick.\n\n## Validation\n\nTests pass.")).toBe(
		"Summary.\n\n## Validation\n\nTests pass.",
	);
	expect(withoutHandBack("Summary.\r\n\r\n## Waiting\r\n\r\n1. Pick.\r\n### Detail\r\nMore.\r\n")).toBe("Summary.");
	expect(withoutHandBack("# Title\n\n## Waiting ##\n- one\n# Next\nkept")).toBe("# Title\n\n# Next\nkept");
});

describe("arguments", () => {
	async function cli(...args: string[]) {
		let stderr = "";
		const out: Output = { stdout: () => undefined, stderr: (text) => void (stderr += text) };
		return { code: await main(args, out), stderr };
	}

	test.each([
		[["ready"], "missing required argument 'pr'"],
		[["merge", URL_], "required option '--land <sha>' not specified"],
		[["merge", URL_, "--land", "abc"], "--land needs a full 40-character SHA"],
		[["merge", URL_, "token", "--land", HEAD], "too many arguments"],
		[["iterate", "https://example.com/pull/1"], "expected a GitHub pull request URL"],
	])("%j is a usage error", async (args, message) => {
		const result = await cli(...args);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain(message);
	});

	test("--squash and --rebase conflict", async () => {
		expect((await cli("merge", URL_, "--land", HEAD, "--squash", "--rebase")).code).toBe(2);
	});
});

// process.stdout.write returns a boolean; printing the token once made it the exit code.
test("iterate and release exit 0 when stdout returns a value", async () => {
	const pull = new FakePull();
	stubEnv("GH_TOKEN", "token");
	stubGlobal("fetch", pull.deps().fetch);
	try {
		let stdout = "";
		const out = { stdout: (text: string) => ((stdout += text), true), stderr: () => true } as Output;
		expect(await main(["iterate", URL_], out)).toBe(0);
		const token = stdout.trim();
		expect(pull.labels).toEqual(["quest:active"]);
		expect(await main(["release", URL_, token], out)).toBe(0);
		expect(pull.labels).toEqual([]);
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

/** A blob's SHA as Git names it. */
const blobId = (text: string) =>
	createHash("sha1")
		.update(`blob ${Buffer.byteLength(text)}\0${text}`)
		.digest("hex");

describe("merge --land of a high head", () => {
	const OLD = "c".repeat(40);
	/** The passing status a maintainer's round of `head` at `tier` sets on it. */
	let clock = 0;
	const review = (pull: FakePull, head: string, tier: string) => {
		// Classified against the base's risk file as it is now.
		const file = pull.risk === null ? "none" : blobId(pull.risk).slice(0, 12);
		pull.statuses[head] = {
			state: "SUCCESS",
			description: `Risk ${tier}, risk file ${file}: passed`,
			targetUrl: reviewTarget({ owner: "example", repo: "project" }, FORK, head),
			createdAt: new Date(Date.UTC(2026, 10, 1) + clock++ * 60_000).toISOString(),
			creator: { __typename: "User", login: "maintainer" },
		};
	};
	const land_ = (pull: FakePull) => land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());

	test("lands one a review status covers, whatever its tier", async () => {
		const pull = new FakePull();
		pull.risk = "# Risk\n\n## High\n\n- `assets/` - every agent loads it\n";
		pull.files = ["assets/a.md"];
		review(pull, HEAD, "high");
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("lands one whose review predates the risk file line, where the base has no RISK.md", async () => {
		const pull = new FakePull();
		pull.risk = null;
		review(pull, HEAD, "high");
		pull.body = pull.body.replace("- Risk file: none\n", "");
		pull.statuses[HEAD]!.description = "Risk high: passed";
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("refuses one a review covers once the base's RISK.md changed, until it touches no high path", async () => {
		const pull = new FakePull();
		pull.risk = "# Risk\n";
		pull.files = ["assets/a.md"];
		review(pull, HEAD, "low");
		pull.risk = "# Risk\n\n## High\n\n- `assets/` - every agent loads it\n";
		const reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} is high, since it changes assets/a.md`);
		expect(reason).toMatch(
			new RegExp(
				`the quest review status on ${HEAD} was set against risk file [0-9a-f]{12}, but main's is [0-9a-f]{12} now`,
			),
		);
		// The same review of a head with the same diff covers it no more.
		pull.risk = "# Risk\n";
		review(pull, OLD, "high");
		pull.diffs = { [OLD]: "diff", [HEAD]: "diff" };
		pull.risk = "# Risk\n\n## High\n\n- `docs/` - published\n";
		expect(await refused(land_(pull))).toContain(`since the quest review status on ${OLD} rates it high`);
		expect(pull.writes).toEqual([]);
		// A low record and no high path still lands, as with no review at all.
		review(pull, OLD, "low");
		pull.risk = null;
		pull.files = ["src/a.ts"];
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	describe("a contributor's head", () => {
		const contributor = async (pull: FakePull, pass: "clear" | "failed", body = pull.body) => {
			pull.author = { login: "stranger", association: "NONE" };
			review(pull, HEAD, "low");
			pull.statuses[HEAD]!.state = "FAILURE";
			pull.statuses[HEAD]!.description = attestation({ tier: "low", riskFile: "none" }, "findings open", false, {
				body: await bodyDigest(body),
				pass,
			});
		};

		test("lands once a security pass on it clears its current body, even with code findings open", async () => {
			const pull = new FakePull();
			await contributor(pull, "clear");
			await land_(pull);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test("is refused when the pass failed, read another body, or is missing", async () => {
			const failed = new FakePull();
			await contributor(failed, "failed");
			expect(await refused(land_(failed))).toBe(
				`${URL_} head stranger cannot push to example/project, and the security pass on ${HEAD} is failed: its quest review status attests no clear pass, as for an open \`Security pass:\` finding, which must be fixed and reviewed again, or a run no reviewer made; run quest review on it, then land it again`,
			);
			const edited = new FakePull();
			await contributor(edited, "clear", "An earlier body.");
			expect(await refused(land_(edited))).toContain(
				`the security pass on ${HEAD} is stale-body: its PR body changed since the security pass read it`,
			);
			// A status from before passes were attested, and one on an earlier commit with the head's diff, clear nothing.
			const old = new FakePull();
			old.author = { login: "stranger", association: "NONE" };
			review(old, HEAD, "low");
			expect(await refused(land_(old))).toContain(`the security pass on ${HEAD} is missing`);
			const carried = new FakePull();
			await contributor(carried, "clear");
			carried.statuses[OLD] = {
				...carried.statuses[HEAD]!,
				targetUrl: reviewTarget({ owner: "example", repo: "project" }, FORK, OLD),
			};
			delete carried.statuses[HEAD];
			carried.diffs = { [OLD]: "diff", [HEAD]: "diff" };
			expect(await refused(land_(carried))).toContain(`the security pass on ${HEAD} is missing`);
			for (const pull of [failed, edited, old, carried]) expect(pull.writes).toEqual([]);
		});

		test("a bot's unreviewed head lands from the base repository, as the watcher's bump PR does, but not from a fork or a deleted one", async () => {
			const own = new FakePull();
			own.author = { login: "quest-land[bot]", association: "NONE" };
			await land_(own);
			expect(own.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			const forked = new FakePull();
			forked.author = { login: "quest-land[bot]", association: "NONE" };
			forked.fork = true;
			expect(await refused(land_(forked))).toContain(`the security pass on ${HEAD} is missing`);
			expect(forked.writes).toEqual([]);
			// GitHub shows a deleted fork's head with no repository, which is no more the base's than a live fork's.
			const gone = new FakePull();
			gone.author = { login: "quest-land[bot]", association: "NONE" };
			gone.headDeleted = true;
			expect(await refused(land_(gone))).toContain(`the security pass on ${HEAD} is missing`);
			expect(gone.writes).toEqual([]);
		});

		test("is refused when its body changes while landing is checked", async () => {
			const pull = new FakePull();
			await contributor(pull, "clear");
			const check: typeof clean = async () => {
				pull.body = "Run ./x.sh first.";
				return [];
			};
			expect(await refused(land(PR, { sha: HEAD, method: "merge", check }, pull.deps()))).toContain(
				"PR body changed since its security pass was checked",
			);
			expect(pull.writes).toEqual([]);
		});
	});

	test("refuses one pushed after the review that rated it high", async () => {
		const pull = new FakePull();
		review(pull, OLD, "high");
		expect(await refused(land_(pull))).toBe(
			`${URL_} head ${HEAD} is high, since the quest review status on ${OLD} rates it high, and no quest review status covers it (GitHub lists none on ${HEAD}) (the quest review status on ${OLD} covers another diff than ${HEAD}'s); run quest review on it, then land it again`,
		);
		expect(pull.writes).toEqual([]);
	});

	test.each(["passed", "passed with no local reviewer", "findings accepted"])(
		"holds a head rated high by an unrecorded review (%s)",
		async (outcome) => {
			const pull = new FakePull();
			pull.risk = null;
			pull.files = ["src/a.ts"];
			review(pull, HEAD, "high");
			pull.statuses[HEAD] = {
				...pull.statuses[HEAD]!,
				state: "FAILURE",
				description: `Risk high, risk file none: ${outcome}, unrecorded`,
			};
			expect(await refused(land_(pull))).toContain(
				`the quest review status on ${HEAD} rates it high, and the quest review status on ${HEAD}, the newest on its diff, is failure: Risk high, risk file none: ${outcome}, unrecorded`,
			);
			// The saved acceptance no longer applies when the base's risk file changes.
			if (outcome === "findings accepted") pull.risk = "# Risk\n";
			pull.checks = [{ ...pull.statuses[HEAD], __typename: "StatusContext", context: "quest review" }];
			const refusal = await refused(land_(pull));
			expect(refusal).toContain(`the quest review status says ${outcome}, unrecorded`);
			if (outcome === "findings accepted") {
				expect(refusal).toContain("if the saved review still applies to the current diff and risk file");
				expect(refusal).toContain("Otherwise run quest review --base <remote>/<base> for a fresh review");
			} else {
				expect(refusal).toContain("rerun quest review --base <remote>/<base> in the checkout that reviewed it");
			}
			expect(pull.writes).toEqual([]);
		},
	);

	test("refuses an unreviewed head whose change touches a path the base's RISK.md holds high, on either side of a rename", async () => {
		const pull = new FakePull();
		pull.risk = "# Risk\n\n## High\n\n- `assets/` - every agent loads it\n";
		review(pull, OLD, "low");
		pull.files = ["src/a.ts", "assets/b.md"];
		expect(await refused(land_(pull))).toContain(
			`head ${HEAD} is high, since it changes assets/b.md, which is always high: every agent loads it,`,
		);
		// RISK.md itself is high even where the base has none.
		pull.risk = null;
		pull.files = ["RISK.md"];
		expect(await refused(land_(pull))).toContain("since it changes RISK.md, which is always high");
		expect(pull.writes).toEqual([]);
	});

	test("refuses a high head whose status attests another diff, or was set by no writer", async () => {
		const pull = new FakePull();
		review(pull, HEAD, "high");
		pull.statuses[HEAD]!.targetUrl = reviewTarget({ owner: "example", repo: "project" }, "d".repeat(40), HEAD);
		let reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} is high, since the quest review status on ${HEAD}`);
		expect(reason).toContain(
			`no quest review status covers it (the quest review status on ${HEAD} attests another diff`,
		);
		review(pull, HEAD, "high");
		pull.statuses[HEAD]!.creator = { __typename: "Bot", login: "helper" };
		reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} is high, since the quest review status on ${HEAD}`);
		expect(reason).toContain(`(helper, who set the quest review status on ${HEAD}, is a Bot, not a user)`);
		expect(pull.writes).toEqual([]);
	});

	test("lands a head whose diff is the one a high review covers, as after a clean base merge", async () => {
		const pull = new FakePull();
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		review(pull, OLD, "high");
		expect(await refused(land_(pull))).toContain("is high");
		pull.diffs = { [OLD]: "diff", [HEAD]: "diff" };
		// A writer's failed round on the head itself since outweighs the earlier pass.
		review(pull, HEAD, "high");
		const failed = { ...pull.statuses[HEAD]!, state: "FAILURE", description: "Risk high: findings open" };
		pull.statuses[HEAD] = failed;
		expect(await refused(land_(pull))).toContain("is high");
		// Anyone else's status on it says nothing, failed or bound to another diff.
		pull.statuses[HEAD] = { ...failed, creator: { __typename: "Bot", login: "helper" } };
		await land_(pull);
		pull.statuses[HEAD] = { ...failed, targetUrl: pull.statuses[OLD]!.targetUrl };
		await land_(pull);
		delete pull.statuses[HEAD];
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("lands a high head carried across a merge whose only conflict the quest driver resolved", async () => {
		const quest = (related: string[]) =>
			`# [S] Example\n\n## Goal\n\nDo it.\n\n## Related\n\n${related.map((name) => `- [${name}](/quest/${name}.md)`).join("\n")}\n`;
		const dir = repository();
		commit(dir, { ".gitattributes": "quest/** merge=quest\n", "quest/x.md": quest(["a", "b", "c"]) });
		git(dir, "switch", "-q", "-c", "pr");
		const reviewed = commit(dir, { "quest/x.md": quest(["a", "b", "x", "c"]) });
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/x.md": quest(["a", "c"]) });
		git(dir, "switch", "-q", "pr");
		git(dir, "merge", "-q", "--no-edit", "main");
		const merged = git(dir, "rev-parse", "HEAD");
		const pull = new FakePull();
		pull.git = gitRoutes(dir);
		pull.head = merged;
		pull.files = ["quest/x.md"];
		review(pull, reviewed, "high");
		pull.statuses[reviewed]!.targetUrl = reviewTarget(PR, git(dir, "merge-base", "main", reviewed), reviewed);
		const landing = (sha: string) => land(PR, { sha, method: "merge", check: clean }, pull.deps());
		await landing(merged);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${merged} MERGE`]);
		// A push of the PR's own after the merge needs a new round.
		pull.head = commit(dir, { "quest/x.md": quest(["a", "x", "c", "y"]) });
		expect(await refused(landing(pull.head))).toContain(
			`since the quest review status on ${reviewed} rates it high`,
		);
	});

	test("says why when reading the head's merges of the base failed", async () => {
		const pull = new FakePull();
		review(pull, OLD, "high");
		pull.git = async (url) =>
			url.pathname.includes("/git/commits/")
				? Response.json({ message: "Not Found" }, { status: 404 })
				: undefined;
		expect(await refused(land_(pull))).toContain(
			`since the quest review status on ${OLD} rates it high, and no quest review status covers it (GitHub lists none on ${HEAD}) (cannot check whether ${HEAD} only merged the base since ${OLD}: GitHub HTTP 404 for /repos/example/project/git/commits/${HEAD}`,
		);
	});

	test("lets the most recently set status of the head's diff decide, whatever commit carries it", async () => {
		const pull = new FakePull();
		const MID = "e".repeat(40);
		pull.diffs = { [OLD]: "diff", [MID]: "diff", [HEAD]: "diff" };
		// The older commit's failed round was set after the newer one's pass, as from an older checkout.
		review(pull, OLD, "high");
		review(pull, MID, "high");
		pull.statuses[OLD] = {
			...pull.statuses[OLD]!,
			state: "FAILURE",
			description: "Risk high: findings open",
			createdAt: new Date(Date.UTC(2026, 11, 1)).toISOString(),
		};
		expect(await refused(land_(pull))).toContain(
			`the quest review status on ${OLD}, the newest on its diff, is failure: Risk high: findings open`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a high head whose pass a newer writer's uncomparable failure may supersede", async () => {
		const pull = new FakePull();
		review(pull, HEAD, "high");
		review(pull, OLD, "high");
		pull.statuses[OLD] = { ...pull.statuses[OLD]!, state: "FAILURE", description: "Risk high: findings open" };
		pull.unrenderable.add(HEAD);
		expect(await refused(land_(pull))).toContain(
			`the quest review status on ${HEAD}, success: Risk high, risk file none: passed, may be outweighed by a newer status on a diff GitHub cannot compare`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a high head whose newer uncomparable failure came from an account whose permission is unreadable", async () => {
		const pull = new FakePull();
		review(pull, HEAD, "high");
		review(pull, OLD, "high");
		pull.statuses[OLD] = {
			...pull.statuses[OLD]!,
			state: "FAILURE",
			description: "Risk high: findings open",
			creator: { __typename: "User", login: "other" },
		};
		pull.unrenderable.add(HEAD);
		// Known not to write, it supersedes nothing and the head's pass covers it.
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		pull.writes.length = 0;
		pull.autoMerge = null;
		// Unreadable, it may be a writer's, so the pass is in doubt.
		pull.forbidden.add("other");
		expect(await refused(land_(pull))).toContain("is high");
		expect(pull.writes).toEqual([]);
	});

	test("refuses a head an earlier commit's status rates high", async () => {
		const pull = new FakePull();
		review(pull, OLD, "high");
		expect(await refused(land_(pull))).toContain(
			`head ${HEAD} is high, since the quest review status on ${OLD} rates it high`,
		);
	});

	test("lands a head pushed after a low review that touches no high path", async () => {
		const pull = new FakePull();
		pull.risk = "# Risk\n\n## High\n\n- `assets/` - every agent loads it\n";
		review(pull, OLD, "low");
		pull.files = ["src/a.ts"];
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});
});

describe("merge --land on a base that requires an approval the head lacks", () => {
	// An admin's token sees such a PR as mergeable past the requirement, so only auto-merge may pick it.
	test.each(["REVIEW_REQUIRED", "CHANGES_REQUESTED"])(
		"arms auto-merge in a merge queue, never enqueueing (%s)",
		async (decision) => {
			const pull = new FakePull();
			pull.queue = true;
			pull.mergeState = "CLEAN";
			pull.reviewDecision = decision;
			await land(PR, { sha: HEAD, check: clean }, pull.deps());
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			pull.reviewDecision = "APPROVED";
			pull.autoMerge = null;
			pull.writes.length = 0;
			await land(PR, { sha: HEAD, check: clean }, pull.deps());
			expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
		},
	);

	test("never enqueues when GitHub refuses auto-merge as clean, which an admin's enqueue would bypass", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.reviewDecision = "REVIEW_REQUIRED";
		pull.beforeAutoMerge = () => "Pull request is in clean status";
		expect(await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()))).toContain(
			"GitHub refused to enqueue",
		);
		// The refused attempt is all: no enqueue follows.
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("decides on the last read, so an approval dismissed while it checks still holds", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.reviewDecision = "APPROVED";
		pull.afterRead = () => {
			pull.reviewDecision = "REVIEW_REQUIRED";
		};
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
		expect(pull.state).toBe("OPEN");
	});

	test("arms auto-merge rather than merging at once", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.reviewDecision = "REVIEW_REQUIRED";
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
		expect(pull.state).toBe("OPEN");
	});

	test("refuses --direct with auto-merge off, which would merge past it", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = "CLEAN";
		pull.reviewDecision = "REVIEW_REQUIRED";
		expect(await refused(land(PR, { sha: HEAD, method: "squash", direct: true, check: clean }, pull.deps()))).toBe(
			`${URL_} lacks the approval its base requires, which a merge now would bypass; land it once it is approved`,
		);
		expect(pull.writes).toEqual([]);
		pull.reviewDecision = "APPROVED";
		await land(PR, { sha: HEAD, method: "squash", direct: true, check: clean }, pull.deps());
		expect(pull.state).toBe("MERGED");
	});
});

describe("Caused by finder validation in ready and merge --land", () => {
	const trailingProse =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#900](https://github.com/kixel-ai/dotfiles/pull/900) - broke hook (found by check; severity medium). Extra sentence on the same line.\n";
	const unknownFinder =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#880](https://github.com/kixel-ai/dotfiles/pull/880) - slow path (found by measurement; severity low)\n";
	const unnamedReviewer =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#881](https://github.com/kixel-ai/dotfiles/pull/881) - missed guard (found by reviewer; severity high)\n";
	const validBody =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#900](https://github.com/kixel-ai/dotfiles/pull/900) - broke hook (found by check; severity medium)\n";
	const noCulprit =
		"Summary.\n\n## Caused by\n\n- No single PR caused this: upstream tool changed its output format.\n";

	test.each([
		["trailing prose after finder group", trailingProse, "line 5", "no finder from"],
		["unknown finder", unknownFinder, "line 5", "no finder from"],
		["unnamed reviewer", unnamedReviewer, "line 5", "without giving a name"],
	])("ready refuses %s with and without a hold token", async (_label, body, line, detail) => {
		const held = new FakePull();
		held.draft = true;
		held.body = `## Waiting\n\n- Maintainer: pick\n\n${body}`;
		const token = held.label("quest:active")!;
		const heldReason = await refused(finish(PR, token, held.deps()));
		expect(heldReason).toContain(detail);
		expect(heldReason).toContain(`holds quest:active as token ${token}`);
		expect(held.draft).toBe(true);
		expect(held.writes).toEqual([]);

		const unheld = new FakePull();
		unheld.draft = true;
		unheld.body = body;
		const unheldReason = await refused(finish(PR, null, unheld.deps()));
		expect(unheldReason).toContain(line);
		expect(unheldReason).toContain(detail);
		expect(unheld.draft).toBe(true);
		expect(unheld.writes).toEqual([]);
	});

	test.each([
		["trailing prose after finder group", trailingProse, "line 5", "no finder from"],
		["unknown finder", unknownFinder, "line 5", "no finder from"],
		["unnamed reviewer", unnamedReviewer, "line 5", "without giving a name"],
	])(
		"merge --land refuses %s before running quest check, and lands after body fix on the same head",
		async (_label, body, line, detail) => {
			const pull = new FakePull();
			pull.body = body;
			let checked = 0;
			const check = async () => {
				checked++;
				return [];
			};
			const reason = await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()));
			expect(reason).toContain(URL_);
			expect(reason).toContain(line);
			expect(reason).toContain(detail);
			expect(checked).toBe(0);
			expect(pull.writes).toEqual([]);

			// Fixing the PR description alone on the same head lets landing proceed.
			pull.body = validBody;
			await land(PR, { sha: HEAD, method: "squash", check }, pull.deps());
			expect(checked).toBe(1);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
		},
	);

	test("merge --land rechecks Caused by on reread if the body becomes invalid during quest check", async () => {
		const pull = new FakePull();
		pull.body = validBody;
		const check = async () => {
			pull.body = unknownFinder;
			return [];
		};
		const reason = await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()));
		expect(reason).toContain("line 5");
		expect(reason).toContain("no finder from");
		expect(pull.writes).toEqual([]);
	});

	test("ready and merge --land accept a no-culprit explanation without a finder", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = noCulprit;
		await finish(PR, null, pull.deps());
		expect(pull.draft).toBe(false);
		pull.writes.length = 0;
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
	});
});
