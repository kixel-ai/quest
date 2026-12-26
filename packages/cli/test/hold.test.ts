import { Refusal } from "@kixel-ai/quest-core/forge";
import { type HeldPull, type HoldEnds, holdClaim, holdClaimNonce } from "@kixel-ai/quest-core/hold";
import { retirementBody, withoutHandBack } from "@kixel-ai/quest-core/pr-body";
import { parseMerges } from "@kixel-ai/quest-protocol/ingest/merges";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import { flushReviews } from "../src/review/queue";
import { tempDir } from "./fixture";
// `quest pr hold`, `ready`, `merge`, and `release`, against a PR replayed in memory.

import { describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, gitRoutes } from "@kixel-ai/quest-core/test/git-history";
import type { BaseMergeReaches, GitHubDependencies, ObjectValue } from "@kixel-ai/quest-github/client";
import { object } from "@kixel-ai/quest-github/client";
import { attestation, bodyDigest, reviewTarget } from "@kixel-ai/quest-github/review-trust";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { baseMergeReaches } from "../src/pr/base-merge";
import { checkpoint } from "../src/pr/checkpoint";
import { finish, land, release, take } from "../src/pr/hold";
import * as landedModule from "../src/pr/landed";
import * as routines from "../src/pr/routine";
import { type SessionHold, type SessionRecord, sessionRecord } from "../src/pr/session-holds";
import { takeover } from "../src/pr/takeover";
import { GitHubWrites } from "../src/pr/writes";
import { readStarted, saveStarted } from "../src/review/routing";
import { clone, tip, UPSTREAM, upstream } from "./claim-fakes";
import { repository } from "./quest-repository";

const realCheck = landedModule.landingCheck;
// `quest pr land` and `quest pr ready` through main would fetch the PR from GitHub to check it; these PRs exist only in memory.
mock.module("../src/pr/landed", () => ({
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
	actor?: { login: string };
}

/** One PR on GitHub: its labels, timeline, and landing state. */
class FakePull {
	state = "OPEN";
	draft = false;
	body = "Summary.";
	/** The claimed quest on the default branch. */
	questText = "# [S] Example\n\n## Goal\n\nShip.\n";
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
	/** The head branch's name. */
	branch = "quest/m0/example";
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
	labelId: string | null = "L";
	/** The `quest:awaiting-pick` label's ID, null until the repository has it. */
	pickLabelId: string | null = null;
	/** The body as each edit left it, newest first, as `userContentEdits` lists it. */
	edits: string[] = [];
	/** Runs before a mutation takes effect, by name: another writer's change, or a failure when it throws. */
	before: Record<string, () => void> = {};
	labels: string[] = [];
	/** The account that adds each label. */
	labeler = "maintainer";
	/** The PR's first commit, as a claim's. */
	claim = "c".repeat(40);
	events: Event[] = [];
	/** Mutations and label writes, in order. */
	readonly writes: string[] = [];
	beforeAutoMerge?: () => string | undefined;
	afterAutoMerge?: () => void;
	dropLabelReply = false;
	/** How many events behind the current timeline a label mutation's reply is. */
	staleLabelReply = 0;
	/** The GraphQL error GitHub answers a pull request read with, if any. */
	failRead?: () => ObjectValue | undefined;
	dropLandingReply = false;
	confirmations = 0;
	/** Runs once `disablePullRequestAutoMerge` has turned auto-merge off. */
	onDisarm?: () => void;
	/** The error GitHub answers `enqueuePullRequest` with, if any. */
	beforeEnqueue?: () => { message: string; type?: string } | undefined;
	reads = 0;
	/** The paths the PR changes, as GitHub's compare lists them. */
	files: string[] = [];
	/** Which of {@link files} the PR deletes. */
	removed = new Set<string>();
	/** Previous path for a renamed entry in {@link files}. */
	renamed: Record<string, string> = {};
	/** Each commit's diff from the base, by SHA; its SHA by default, so no two commits share one. */
	diffs: Record<string, string> = {};
	/** The commits whose diff GitHub refuses to render, as one too large. */
	unrenderable = new Set<string>();
	/** The accounts whose repository permission GitHub refuses to show. */
	forbidden = new Set<string>();
	/** The `quest review` status on each commit, as GraphQL's `StatusContext` gives it. */
	statuses: Record<string, ObjectValue> = {};
	backport = {
		number: 4,
		url: "https://github.com/example/project/pull/4",
		state: "MERGED",
		headRefName: "quest/m0/example",
		headRefOid: "6".repeat(40),
		baseRefName: "release",
		mergeCommit: { oid: "7".repeat(40) },
	};
	/** A real repository's commits, trees, blobs, and comparisons other than the head's with the base. */
	git?: (url: URL, init?: RequestInit) => Promise<Response | undefined>;
	/** Without a repository, every commit is an ordinary one, merging nothing. */
	baseMergeReaches: BaseMergeReaches = async () => false;
	/** The PR's conversation, whose hold claims settle who took it. */
	comments: ObjectValue[] = [];
	/** Runs after each claim is posted: what another session does at that moment. */
	afterClaim?: () => void;
	private clock = Date.parse("2026-10-21T12:00:00Z");

	/** Add a label as GitHub does: re-adding one already on the PR records no event. */
	label(name: string): string | undefined {
		if (this.labels.includes(name)) return undefined;
		this.labels.push(name);
		return this.event("LabeledEvent", { label: { name }, actor: { login: this.labeler } });
	}

	/** Edit the body as GitHub does, whoever does it: the first edit also lists the original. */
	edit(body: string): void {
		if (this.edits.length === 0) this.edits = [this.body];
		this.body = body;
		this.edits.unshift(body);
	}

	/** Comment as `login`, as GitHub lists it. */
	comment(body: string, login = "maintainer", association = "OWNER"): ObjectValue {
		const at = new Date(this.clock++).toISOString();
		const id = 1 + Math.max(0, ...this.comments.map((each) => Number(each.id)));
		const row = { id, body, user: { login }, author_association: association, created_at: at, updated_at: at };
		this.comments.push(row);
		return row;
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
			baseMergeReaches: (merges) => this.baseMergeReaches(merges),
		};
	}

	private async handle(url: URL, init: RequestInit): Promise<Response> {
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as ObjectValue) : {};
		const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
		if (url.pathname === "/repos/example/project")
			return json(200, {
				id: 123,
				full_name: "Example/Renamed",
				default_branch: "main",
				...(this.allowAutoMerge === null ? {} : { allow_auto_merge: this.allowAutoMerge }),
				...this.methods,
			});
		if (url.pathname === "/repos/example/project/issues/7/comments") {
			if (method === "GET") return json(200, this.comments);
			const posted = this.comment(String(body.body));
			this.afterClaim?.();
			return json(201, posted);
		}
		const deleted = /^\/repos\/example\/project\/issues\/comments\/(\d+)$/.exec(url.pathname);
		if (deleted && method === "DELETE") {
			const kept = this.comments.filter(({ id }) => id !== Number(deleted[1]));
			const found = kept.length < this.comments.length;
			this.comments = kept;
			return found ? new Response(null, { status: 204 }) : json(404, {});
		}
		if (url.pathname === "/graphql") {
			const query = String(body.query);
			if (query.includes("viewer { login }")) return json(200, { data: { viewer: { login: "maintainer" } } });
			if (query.includes("labels(first:100)"))
				return json(200, {
					data: {
						node: {
							labels: {
								nodes: this.labels.map(() => ({ id: this.labelId })),
								pageInfo: { hasNextPage: false },
							},
							...(query.includes("LABELED_EVENT") ? this.timeline() : {}),
						},
					},
				});
			if (query.includes("query FileTexts("))
				return json(200, { data: { repository: { f0: { text: this.questText, isTruncated: false } } } });
			const result = this.graphql(query, body.variables as ObjectValue);
			if (
				(this.dropLabelReply && query.includes("LabelsFromLabelable")) ||
				(this.dropLabelReply && query.includes("addLabelsToLabelable"))
			)
				return json(502, {});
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
		const collaboratorMatch = /^\/repos\/example\/project\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
		if (collaboratorMatch) {
			const login = decodeURIComponent(collaboratorMatch[1]!);
			return collaboratorPermission(this.forbidden.has(login) ? 403 : login === "maintainer" ? "write" : 404);
		}
		if (/^\/repos\/example\/project\/branches\/[\w-]+$/.test(url.pathname)) return json(200, { protection: {} });
		if (url.pathname === "/repos/example/project/activity") return json(200, this.pushes);
		if (url.pathname === "/repos/example/project/actions/runs" && url.searchParams.get("head_sha") === this.head)
			return json(200, { total_count: this.runs.length, workflow_runs: this.runs });
		const compared = /^\/repos\/example\/project\/compare\/[\w-]+\.\.\.(\w+)$/.exec(url.pathname);
		const routed = compared?.[1] === this.head ? undefined : await this.git?.(url, init);
		if (routed) return routed;
		if (/^\/repos\/example\/project\/git\/ref\/heads\/[\w-]+$/.test(url.pathname))
			return json(200, { object: { sha: this.base } });
		if (compared && new Headers(init.headers).get("Accept") === "application/vnd.github.diff")
			return this.unrenderable.has(compared[1]!)
				? json(406, { message: "diff too large" })
				: new Response(this.diffs[compared[1]!] ?? compared[1]);
		if (compared) {
			const files = this.files.map((filename) => ({
				filename,
				...(this.removed.has(filename) ? { status: "removed" } : {}),
				...(this.renamed[filename] ? { status: "renamed", previous_filename: this.renamed[filename] } : {}),
			}));
			// Only `quest pr land`'s own check of the head against the base, which asks for one commit.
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
		if (/^\/repos\/example\/project\/rules\/branches\/[\w-]+$/.test(url.pathname)) {
			const checks = this.required.map((context) => ({ context }));
			return json(200, [
				...(checks.length ? [{ type: "required_status_checks", parameters: { required_status_checks: checks } }] : []),
				...this.rules,
			]);
		}
		if (url.pathname === "/repos/example/project/pulls/7" && method === "GET")
			return json(200, {
				number: 7,
				title: "fix: it",
				body: this.body,
				user: { login: this.author.login, type: this.author.login.endsWith("[bot]") ? "Bot" : "User" },
				author_association: this.author.association,
				base: { ref: this.baseRef, repo: { id: 1 } },
				head: { sha: this.head, repo: this.headDeleted ? null : { id: this.fork ? 2 : 1 } },
			});
		return json(404, { message: `no route for ${method} ${url.pathname}` });
	}

	private graphql(query: string, variables: ObjectValue): ObjectValue {
		if (query.startsWith("mutation")) {
			const name = /\{\s*(\w+)\(/.exec(query)![1];
			try {
				this.before[name!]?.();
			} catch (error) {
				return { errors: [{ message: (error as Error).message }] };
			}
			if (name === "createLabel") {
				expect(variables.repository).toBe("R");
				expect(["quest:active", "quest:awaiting-pick"]).toContain(String(variables.name));
				const id = variables.name === "quest:active" ? "created" : "P";
				if (variables.name === "quest:active") this.labelId = id;
				else this.pickLabelId = id;
				return { data: { createLabel: { label: { id } } } };
			}
			if (variables.id !== "PR_7") throw new Error("mutation on the wrong PR");
			if (name === "updatePullRequest") {
				this.edit(String(variables.body));
				this.writes.push("edit body");
				const nodes = this.edits.map((diff) => ({ diff }));
				return { data: { updatePullRequest: { pullRequest: { userContentEdits: { nodes } } } } };
			}
			if (name === "addLabelsToLabelable" || name === "removeLabelsFromLabelable") {
				if (!this.viewerCanLabel) return { errors: [{ type: "FORBIDDEN", message: "Must have triage access" }] };
				expect([this.labelId, this.pickLabelId]).toContain(variables.label as string);
				const label = variables.label === this.labelId ? "quest:active" : "quest:awaiting-pick";
				const add = name === "addLabelsToLabelable";
				if (add) this.label(label);
				else this.labels = this.labels.filter((each) => each !== label);
				this.writes.push(`${add ? "add" : "remove"} ${label}`);
				if (!add) return { data: { removeLabelsFromLabelable: { clientMutationId: null } } };
				const labelable = this.timeline(this.staleLabelReply);
				return { data: { addLabelsToLabelable: { labelable } } };
			}
			const method = variables.method ?? /mergeMethod: (\w+)/.exec(query)?.[1];
			const body = variables.body ? ` ${String(variables.body)}` : "";
			this.writes.push([name, variables.sha, method].filter(Boolean).join(" ") + body);
			if (variables.sha !== undefined && variables.sha !== this.head)
				return { errors: [{ message: "Head ref has moved" }] };
			if (name === "markPullRequestReadyForReview") this.draft = false;
			if (name === "convertPullRequestToDraft") this.draft = true;
			if (name === "mergePullRequest") this.state = "MERGED";
			if (name === "enablePullRequestAutoMerge") {
				const reason = this.beforeAutoMerge?.();
				if (reason) return { errors: [{ message: reason }] };
				// Like GitHub, enabling it again keeps the existing request and its commit body.
				this.autoMerge ??= { enabledAt: "2026-10-21T12:00:00Z", commitBody: variables.body ?? null };
				this.event("AutoMergeEnabledEvent");
				this.afterAutoMerge?.();
			}
			if (name === "disablePullRequestAutoMerge") {
				this.autoMerge = null;
				this.onDisarm?.();
			}
			if (name === "enqueuePullRequest") {
				const error = this.beforeEnqueue?.();
				if (error) return { errors: [error] };
				this.queueEntry = this.entry();
			}
			return { data: { [name]: { pullRequest: this.landing(), mergeQueueEntry: this.queueEntry } } };
		}
		if (query.includes("query BodyTarget"))
			return { data: { repository: { pullRequest: { id: "PR_7", body: this.body } } } };
		if (query.includes("query Backport") || query.includes("query LandingComments")) {
			expect(variables.number).toBe(this.backport.number);
			const comments = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
			const pullRequest = query.includes("query Backport") ? this.backport : { comments };
			return { data: { repository: { pullRequest } } };
		}
		if (query.includes("query ReviewStatuses"))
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
		if (query.includes("query RequiredPostersBatch(")) {
			const rollup = {
				statusCheckRollup: {
					contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: this.checks },
				},
			};
			const entries: Record<string, unknown> = {};
			for (const match of query.matchAll(/\b(c\d+): object\(oid: \$o\d+\)/g)) entries[match[1]!] = rollup;
			return { data: { repository: entries } };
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
		const failure = this.failRead?.();
		if (failure) return { errors: [failure] };
		const read = this.read();
		this.afterRead?.();
		return read;
	}

	private read(): ObjectValue {
		return {
			data: {
				repository: {
					id: "R",
					databaseId: 123,
					active: this.labelId ? { id: this.labelId } : null,
					awaitingPick: this.pickLabelId ? { id: this.pickLabelId } : null,
					pullRequest: {
						id: "PR_7",
						number: 7,
						author: { __typename: "User", login: this.author.login },
						baseRepository: { databaseId: 123 },
						claim: { nodes: [{ commit: { oid: this.claim } }] },
						url: URL_,
						state: this.state,
						isDraft: this.draft,
						body: this.body,
						isCrossRepository: this.fork,
						headRepository: { nameWithOwner: this.fork ? "stranger/project" : "example/project" },
						viewerDidAuthor: this.viewerDidAuthor,
						viewerCanLabel: this.viewerCanLabel,
						updatedAt: new Date(this.clock).toISOString(),
						baseRefName: this.baseRef,
						baseRefOid: this.base,
						headRefName: this.branch,
						headRefOid: this.head,
						mergeStateStatus: this.mergeState,
						reviewDecision: this.reviewDecision,
						isMergeQueueEnabled: this.queue,
						isInMergeQueue: this.queueEntry !== null,
						autoMergeRequest: this.autoMerge,
						mergeQueueEntry: this.queueEntry,
						labels: { nodes: this.labels.map((name) => ({ name })) },
						...this.timeline(),
					},
				},
			},
		};
	}

	private timeline(behind = 0): ObjectValue {
		const end = this.events.length - behind;
		return { timelineItems: { nodes: this.events.slice(Math.max(0, end - 100), end) } };
	}

	private landing(): ObjectValue {
		return {
			headRefOid: this.head,
			headRefName: this.branch,
			headRepository: { nameWithOwner: "example/project" },
			merged: this.state === "MERGED",
			autoMergeRequest: this.autoMerge,
			mergeQueueEntry: this.queueEntry,
		};
	}

	entry(): ObjectValue {
		return { state: "QUEUED", headCommit: { oid: MERGE_GROUP }, pullRequest: { headRefOid: this.head } };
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
			const out: Output = {
				stdout: (text) => {
					stdout += text;
				},
				stderr: (text) => {
					stderr += text;
				},
			};
			expect(await main(["pr", "hold", URL_], out)).toBe(0);
			expect(stdout).toBe("");
			expect(stderr).toContain("continuing without a hold");
			expect(pull.writes).toEqual([]);

			// A maintainer's hold still blocks both operations, including a hold taken after iterate.
			pull.label("quest:active");
			expect(await main(["pr", "hold", URL_], out)).toBe(3);
			expect(await main(["pr", "ready", URL_], out)).toBe(3);
			expect(pull.writes).toEqual([]);
			pull.labels = [];

			// The session clears Waiting during its normal PR body edit once the decisions are settled.
			expect(await main(["pr", "edit", URL_, "--body", "Summary."], out)).toBe(0);
			expect(await main(["pr", "ready", URL_], out)).toBe(0);
			expect(stdout).toEndWith("not landed: you cannot push to the base repository\n");
			expect(pull.draft).toBe(false);
			expect(pull.body).toBe("Summary.");
			expect(pull.writes).toEqual(["edit body", "markPullRequestReadyForReview"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("ready releases the hold before it considers landing, and --keep-hold keeps it", async () => {
		const pull = new FakePull();
		pull.draft = true;
		const token = pull.label("quest:active")!;
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		let stdout = "";
		const out: Output = {
			stdout: (text) => {
				stdout += text;
			},
			stderr: () => {},
		};
		try {
			expect(await main(["pr", "ready", URL_, "--token", token, "--keep-hold"], out)).toBe(0);
			expect(stdout).toBe(`${token}\n`);
			expect(pull.draft).toBe(false);
			expect(pull.labels).toEqual(["quest:active"]);

			// The PR is already ready, so a second call only hands it back and tries to land it.
			stdout = "";
			expect(await main(["pr", "ready", URL_, "--token", token], out)).toBe(0);
			expect(stdout).toStartWith("not landed: ");
			expect(pull.labels).toEqual([]);
			expect(pull.writes).toEqual(["markPullRequestReadyForReview", "remove quest:active"]);

			// A landing that failed after the release is retried without the token.
			stdout = "";
			expect(await main(["pr", "ready", URL_], out)).toBe(0);
			expect(stdout).toStartWith("not landed: ");

			// An open question it drops leaves the PR for a pick, before anything else is asked.
			stdout = "";
			pull.body = "## Waiting\n\n- [x] Maintainer: keep x?";
			expect(await main(["pr", "ready", URL_, "--token", pull.label("quest:active")!], out)).toBe(0);
			expect(stdout).toStartWith("not landed: it had a ## Waiting section");
			expect(pull.labels).toEqual(["quest:awaiting-pick"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("iterate names the PR's branch for a lone Codex session, which a detached checkout does not", async () => {
		const pull = new FakePull();
		const env = { XDG_STATE_HOME: tempDir() };
		const transcript = join(env.XDG_STATE_HOME, "rollout.jsonl");
		writeFileSync(transcript, "");
		for (const session of ["taker", "coordinator"])
			saveStarted(env, "codex", session, {
				origin: "example/project",
				repositories: ["example/project"],
				branch: null,
				transcript,
			});
		const reached = (session: string) => readStarted(env, "codex", session)?.branches?.map((b) => b.name);
		stubEnv("GH_TOKEN", "token");
		stubEnv("XDG_STATE_HOME", env.XDG_STATE_HOME);
		stubEnv("QUEST_INGEST_URL", undefined);
		for (const name of ["CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID"]) stubEnv(name, undefined);
		stubGlobal("fetch", pull.deps().fetch);
		const out: Output = { stdout: () => {}, stderr: () => {} };
		try {
			stubEnv("CODEX_THREAD_ID", "taker");
			expect(await main(["pr", "hold", URL_], out)).toBe(0);
			expect(reached("taker")).toEqual([pull.branch]);
			// One handing the hold on works on nothing itself.
			stubEnv("CODEX_THREAD_ID", "coordinator");
			expect(await main(["pr", "hold", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
			expect(reached("coordinator")).toEqual([pull.branch]);
			expect(await main(["pr", "handoff", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
			expect(reached("coordinator")).toBeUndefined();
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

	test("confirms dropped label replies without repeating either mutation", async () => {
		const pull = new FakePull();
		pull.dropLabelReply = true;
		const hold = await take(PR, null, pull.deps());
		await release(PR, hold!.token, pull.deps());
		expect(pull.writes).toEqual(["add quest:active", "remove quest:active"]);
	});

	/** A PR held once before, on which every read after a label is added hits the rate limit. */
	const limited = () => {
		const pull = new FakePull();
		pull.label("quest:active");
		pull.labels = [];
		pull.failRead = () =>
			pull.writes.length > 0 ? { type: "RATE_LIMITED", message: "API rate limit exceeded" } : undefined;
		return { pull, deps: { ...pull.deps(), quota: "fail" as const } };
	};
	test("rereads the timeline when the label's reply lists only an earlier hold", async () => {
		const { pull, deps } = limited();
		pull.staleLabelReply = 1;
		pull.failRead = undefined;
		expect((await take(PR, null, deps))?.token).toBe("LabeledEvent_2");
	});
	test("rereads when a stale mutation reply reveals a hold older than the first page", async () => {
		const pull = new FakePull();
		pull.label("quest:active");
		pull.labels = [];
		for (let i = 0; i < 100; i++) pull.label(`other-${i}`);
		// The mutation's timeline lags the first read by one event, exposing the old hold.
		pull.staleLabelReply = 2;
		expect((await take(PR, null, pull.deps()))?.token).toBe("LabeledEvent_102");
	});
	test("says the label may be on the PR when that reread fails", async () => {
		const { pull, deps } = limited();
		pull.staleLabelReply = 1;
		const error = await take(PR, null, deps).catch((caught: Error) => caught);
		expect(error).toBeInstanceOf(Error);
		const { message } = error as Error;
		expect(message).toContain("rate limit");
		expect(message).toContain(`quest:active may already be on ${URL_}`);
		expect(message).toContain("quest pr status");
		expect(message).not.toContain("quest pr release");
		expect(pull.labels).toEqual(["quest:active"]);
	});
	test("creates a missing repository label before taking the hold", async () => {
		const pull = new FakePull();
		pull.labelId = null;
		expect(await take(PR, null, pull.deps())).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.labelId).toBe("created");
	});
	test("labels it quest:active and prints the event that added the label as the token", async () => {
		const pull = new FakePull();
		const hold = await take(PR, null, pull.deps());
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test("refuses a draft its starter still holds, and takes one handed back or with takeover", async () => {
		const pull = new FakePull();
		pull.draft = true;
		expect(await refused(take(PR, null, pull.deps()))).toContain("its starter still holds");
		expect(pull.writes).toEqual([]);

		const taken = await take(PR, null, pull.deps(), { takeover: true });
		expect(taken).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		// Even with --takeover, an active quest:active hold from another session is still refused.
		expect(await refused(take(PR, null, pull.deps(), { takeover: true }))).toContain(
			"held by quest:active, added just now, so stop and report it",
		);

		const handed = new FakePull();
		handed.draft = true;
		handed.body = "Summary.\r\n\r\n## Waiting\r\n\r\n1. Pick one.\r\n";
		expect((await take(PR, null, handed.deps()))?.label).toBe("quest:active");
	});

	const session = { harness: "claude", session: "s1", host: "laptop", at: "2026-10-21T11:00:00Z" };

	test("takes over an ended session's label hold, voiding its token and naming where its work may be", async () => {
		const pull = new FakePull();
		// A label over a starter's draft, as a worker that took one over leaves it.
		pull.draft = true;
		const first = await take(PR, null, pull.deps(), { takeover: true });
		const asked: HeldPull[] = [];
		const warnings: string[] = [];
		const taken: { repositoryId: number; branch: string }[] = [];
		const second = await take(PR, null, pull.deps(warnings), {
			ended: async (holds) => {
				asked.push(...holds);
				return holds.map(() => ({ ended: session }));
			},
			taken: ({ repositoryId, branch }) => void taken.push({ repositoryId, branch }),
		});
		expect(asked).toEqual([{ repositoryId: 123, number: 7, key: first!.token, login: "maintainer" }]);
		expect(second!.token).not.toBe(first!.token);
		expect(taken).toEqual([{ repositoryId: 123, branch: pull.branch }]);
		expect(warnings.join("")).toContain("claude session s1 on host laptop");
		expect(await refused(take(PR, first!.token, pull.deps()))).toContain("another session holds it");
		expect(await take(PR, second!.token, pull.deps())).toEqual(second);
	});

	test("takes over an ended starter's draft by its claim commit", async () => {
		const pull = new FakePull();
		pull.draft = true;
		const hold = await take(PR, null, pull.deps(), {
			ended: async ([held]) => [held!.key === pull.claim ? { ended: session } : { unknown: "wrong key" }],
		});
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.writes).toEqual(["add quest:active"]);
	});

	test("refuses a takeover it cannot prove, one of no hold, and one another session just made", async () => {
		const pull = new FakePull();
		const ends: HoldEnds = async (holds) => holds.map(() => ({ ended: session }));
		expect(await refused(take(PR, null, pull.deps(), { ended: ends }))).toContain("no hold");
		pull.label("quest:active");
		expect(await refused(take(PR, null, pull.deps(), { ended: async () => [{ unknown: "nobody knows" }] }))).toContain(
			"not taken over: nobody knows",
		);
		// Another coordinator proves the same end first and takes it.
		const raced: HoldEnds = async (holds) => {
			pull.labels = [];
			pull.label("quest:active");
			return ends(holds);
		};
		expect(await refused(take(PR, null, pull.deps(), { ended: raced }))).toContain("changed hands");
		expect(pull.writes).toEqual([]);
	});

	const failed = { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "FAILURE" };
	const landing = (status: string) => ({ __typename: "CheckRun", name: "quest queue", status, conclusion: null });

	test("refuses a PR its merge queue is testing until a check on its head fails or the user cancels the build", async () => {
		for (const state of ["AWAITING_CHECKS", "MERGEABLE", "LOCKED"]) {
			const pull = new FakePull();
			pull.queueEntry = { state };
			const message = await refused(take(PR, null, pull.deps()));
			expect(message).toContain(`testing in the merge queue (${state})`);
			expect(message).toContain(`quest wait land ${URL_}`);
			expect(message).toContain(`quest pr hold ${URL_} --interrupt-queue`);
			expect(pull.writes).toEqual([]);
			pull.checks = [failed];
			expect(await take(PR, null, pull.deps())).not.toBeNull();
		}
		const pull = new FakePull();
		pull.queueEntry = { state: "AWAITING_CHECKS" };
		expect(await take(PR, null, pull.deps(), { interruptQueue: true })).not.toBeNull();
		for (const state of ["QUEUED", "UNMERGEABLE"]) {
			const waiting = new FakePull();
			waiting.queueEntry = { state };
			expect(await take(PR, null, waiting.deps())).not.toBeNull();
		}
	});

	test("refuses a PR quest land is testing, not one merely armed, waiting, or dropped", async () => {
		const armed = (checks: ObjectValue[]) =>
			Object.assign(new FakePull(), { autoMerge: { enabledAt: "2026-10-21T12:00:00Z" } as ObjectValue | null, checks });
		const testing = armed([landing("IN_PROGRESS")]);
		expect(await refused(take(PR, null, testing.deps()))).toContain("testing in quest land's queue");
		expect(testing.writes).toEqual([]);
		const dropped = { ...landing("COMPLETED"), conclusion: "FAILURE" };
		for (const checks of [[], [landing("QUEUED")], [dropped], [landing("IN_PROGRESS"), failed]])
			expect(await take(PR, null, armed(checks).deps())).not.toBeNull();
		// The guard comes first; whatever it lets through is disarmed before the hold.
		for (const token of [false, true]) {
			const pull = armed([]);
			const kept = token ? pull.label("quest:active")! : null;
			expect(await take(PR, kept, pull.deps())).not.toBeNull();
			expect(pull.autoMerge).toBeNull();
		}
		const held = armed([landing("IN_PROGRESS")]);
		const token = held.label("quest:active")!;
		expect(await refused(take(PR, token, held.deps()))).toContain(`${URL_} --token <token> --interrupt-queue`);
		expect(held.autoMerge).not.toBeNull();
		expect(await take(PR, token, held.deps(), { interruptQueue: true })).not.toBeNull();
		expect(held.autoMerge).toBeNull();
		// Its check outlives a pick someone disarmed until the watcher's next pass.
		testing.autoMerge = null;
		expect(await take(PR, null, testing.deps())).not.toBeNull();
	});

	test("CLI refuses a PR under test with exit 3, and takes it with --interrupt-queue", async () => {
		const pull = new FakePull();
		pull.queueEntry = { state: "AWAITING_CHECKS" };
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		const out: Output = { stdout: () => {}, stderr: () => {} };
		try {
			expect(await main(["pr", "hold", URL_], out)).toBe(3);
			expect(await main(["pr", "hold", URL_, "--token", "x", "--interrupt-queue"], out)).toBe(3);
			expect(pull.writes).toEqual([]);
			expect(await main(["pr", "hold", URL_, "--interrupt-queue"], out)).toBe(0);
			expect(pull.writes).toEqual(["add quest:active"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("refusals name the command that recovers", async () => {
		const draft = Object.assign(new FakePull(), { draft: true });
		const starter = await refused(take(PR, null, draft.deps()));
		expect(starter).toContain(`quest pr hold ${URL_} --takeover=ended`);
		expect(starter).toMatch(/--takeover=starter$/);
		const unproven = { ended: async () => [{ unknown: "nobody knows" }] };
		expect(await refused(take(PR, null, draft.deps(), unproven))).toContain(`quest pr hold ${URL_} --takeover=starter`);
		const held = new FakePull();
		const token = held.label("quest:active")!;
		expect(await refused(take(PR, null, held.deps()))).toContain(`quest pr hold ${URL_} --takeover=ended`);
		expect(await refused(take(PR, null, held.deps(), unproven))).toContain(`quest pr release ${URL_} --token <token>`);
		held.labels = [];
		expect(await refused(take(PR, token, held.deps()))).toContain(`run quest pr hold ${URL_} to take it again`);
		const uncaused = new FakePull();
		uncaused.body = "## Caused by\n\n- [o/r#1](https://github.com/o/r/pull/1) - broke it";
		const message = await refused(finish(PR, null, uncaused.deps(), clean));
		const template = /"(- \[owner[^"]*)"/.exec(message)![1]!;
		uncaused.body = `## Caused by\n\n${template.replaceAll("#N", "#1")}`;
		expect(await finish(PR, null, uncaused.deps(), clean)).toEqual({ hold: null, cleared: false });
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

	test.each([404, 500])(
		"CLI takes, hands off, and releases a hold whose owner the server answers %d for",
		async (status) => {
			const pull = new FakePull();
			const github = pull.deps().fetch;
			const posts: unknown[] = [];
			stubEnv("GH_TOKEN", "token");
			stubEnv("QUEST_INGEST_URL", "https://kixel.example");
			stubEnv("QUEST_INGEST_TOKEN", "secret");
			stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
			stubEnv("XDG_CONFIG_HOME", tempDir());
			stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (!url.startsWith("https://kixel.example")) return github(input, init);
				if (url.endsWith("/ingest/repositories")) return Response.json({ repositories: ["example/project"] });
				if (url.endsWith("/ingest/holds")) posts.push(JSON.parse(String(init!.body)));
				return new Response("no", { status });
			}) as typeof fetch);
			try {
				let stdout = "";
				let stderr = "";
				const out: Output = {
					stdout: (text) => {
						stdout += text;
					},
					stderr: (text) => {
						stderr += text;
					},
				};
				expect(await main(["pr", "hold", URL_], out)).toBe(0);
				expect(await main(["pr", "handoff", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
				expect(stdout).toBe("LabeledEvent_1\nLabeledEvent_1\n");
				const owner = { number: 7, key: "LabeledEvent_1", harness: "claude", session: "s1", goneAt: null };
				const post = { repositoryId: 123, holds: [expect.objectContaining(owner)] };
				expect(posts).toEqual([post, post]);
				// Without the server's answer nothing is proven, so the hold stays.
				expect(await main(["pr", "hold", URL_, "--takeover=ended"], out)).toBe(3);
				expect(stderr).toContain(`/ingest/pr-state answered HTTP ${status}`);
				expect(await main(["pr", "release", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
				expect(pull.writes).toEqual(["add quest:active", "remove quest:active"]);
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		},
	);
});

describe("sharing one account", () => {
	/** A session's record kept in memory. */
	const memory = (): SessionRecord & { hold: SessionHold | null } => ({
		hold: null,
		read() {
			return this.hold;
		},
		save(hold) {
			this.hold = hold;
		},
		drop() {
			this.hold = null;
		},
	});
	const nonces = (pull: FakePull) => pull.comments.map(({ body }) => holdClaimNonce(body));
	const session = { harness: "claude", session: "s1", host: "laptop", at: "2026-10-21T11:00:00Z" };

	test("the earliest claim on the label's event wins, and the loser deletes its own and refuses", async () => {
		const pull = new FakePull();
		const record = memory();
		// Another session added the same label unseen and claims it a moment later.
		pull.afterClaim = () => {
			pull.afterClaim = undefined;
			pull.comment(holdClaim("LabeledEvent_1.later"));
		};
		const hold = await take(PR, null, pull.deps(), { record });
		expect(record.hold).toMatchObject({ token: hold!.token });
		await release(PR, hold!.token, pull.deps());
		// The loser's own is the loser's to delete, which may be about to look for it.
		expect(nonces(pull)).toEqual(["LabeledEvent_1.later"]);

		// This time the other's claim is there first, though not yet when this session looked.
		const raced = new FakePull();
		raced.before.addLabelsToLabelable = () => void raced.comment(holdClaim("LabeledEvent_1.first"));
		const lost = memory();
		expect(await refused(take(PR, null, raced.deps(), { record: lost }))).toContain("held by quest:active");
		expect(nonces(raced)).toEqual(["LabeledEvent_1.first"]);
		expect(raced.labels).toEqual(["quest:active"]);
		expect(lost.hold).toBeNull();
	});

	test("a claim counts only from an account that may take holds, and on this hold", async () => {
		const pull = new FakePull();
		pull.label("quest:active");
		pull.labels = [];
		pull.comment(holdClaim("LabeledEvent_1.stale"));
		pull.comment(holdClaim("LabeledEvent_2.forged"), "stranger", "NONE");
		const hold = await take(PR, null, pull.deps());
		expect(hold!.token).toBe("LabeledEvent_2");
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual(["LabeledEvent_1.stale", "LabeledEvent_2.forged"]);
	});

	test("a take that failed after adding the label is finished by the same session, not another", async () => {
		const pull = new FakePull();
		const record = memory();
		const failing = pull.deps();
		const { fetch } = failing;
		failing.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method !== "DELETE" && String(input).endsWith("/comments")) throw new TypeError("offline");
			return fetch(input, init);
		}) as typeof globalThis.fetch;
		await expect(take(PR, null, failing, { record })).rejects.toThrow();
		expect(pull.labels).toEqual(["quest:active"]);
		expect(record.hold).toMatchObject({ token: null, after: null });

		expect(await refused(take(PR, null, pull.deps(), { record: memory() }))).toContain("held by quest:active");
		const hold = await take(PR, null, pull.deps(), { record });
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.writes).toEqual(["add quest:active"]);
		expect(record.hold).toMatchObject({ token: "LabeledEvent_1" });
	});

	test("a lost takeover removal reply never causes another session's label to be removed", async () => {
		const pull = new FakePull();
		pull.label("quest:active");
		const ended: HoldEnds = async () => [{ ended: session }];
		const deps = pull.deps();
		pull.dropLabelReply = true;
		deps.sleep = async () => {
			pull.label("quest:active");
			pull.dropLabelReply = false;
		};
		expect(await refused(take(PR, null, deps, { ended }))).toContain("another session holds it");
		expect(pull.writes).toEqual(["remove quest:active"]);
		expect(pull.labels).toEqual(["quest:active"]);
		expect(nonces(pull)).toEqual([]);
	});

	test("a takeover interrupted during removal recovers the old claims even after they leave the timeline page", async () => {
		const pull = new FakePull();
		pull.comment(holdClaim(`${pull.label("quest:active")}.gone`));
		const ended: HoldEnds = async () => [{ ended: session }];
		const record = memory();
		const deps = pull.deps();
		pull.dropLabelReply = true;
		deps.sleep = async () => {
			throw new Error("offline");
		};
		await expect(take(PR, null, deps, { record, ended })).rejects.toThrow("offline");
		expect(nonces(pull)).toHaveLength(2);
		pull.dropLabelReply = false;
		for (let i = 0; i < 100; i++) pull.label(`other-${i}`);
		const hold = await take(PR, null, pull.deps(), { record });
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual([]);
	});

	test("recovery of a takeover cleans up the old claims as well as the replacement", async () => {
		const pull = new FakePull();
		pull.comment(holdClaim(`${pull.label("quest:active")}.gone`));
		const ended: HoldEnds = async () => [{ ended: session }];
		const record = memory();
		pull.failRead = () => (pull.writes.includes("add quest:active") ? { message: "offline" } : undefined);
		await expect(take(PR, null, pull.deps(), { record, ended })).rejects.toThrow("offline");
		pull.failRead = undefined;
		const hold = await take(PR, null, pull.deps(), { record });
		expect(hold!.token).toBe("LabeledEvent_2");
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual([]);
	});

	test("landing refuses a hold taken while releasing its own", async () => {
		const pull = new FakePull();
		const token = pull.label("quest:active")!;
		const request = { sha: HEAD, check: clean, token, released: () => pull.label("quest:active") };
		expect(await refused(land(PR, request, pull.deps()))).toContain("held by quest:active");
		expect(pull.writes).toEqual(["remove quest:active"]);
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test.each([true, false])("an interrupted takeover can resume or give up its claim (resume: %s)", async (resume) => {
		const pull = new FakePull();
		pull.label("quest:active");
		const ended: HoldEnds = async (holds) => holds.map(() => ({ ended: session }));
		const record = memory();
		pull.before.removeLabelsFromLabelable = () => {
			throw new Error("GitHub fell over");
		};
		await expect(take(PR, null, pull.deps(), { record, ended })).rejects.toThrow();
		expect(nonces(pull)).toHaveLength(1);
		pull.before = {};

		if (resume) {
			const hold = await take(PR, null, pull.deps(), { record, ended });
			expect(hold!.token).toBe("LabeledEvent_2");
			await release(PR, hold!.token, pull.deps());
			expect(nonces(pull)).toEqual([]);
			return;
		}
		expect(await refused(take(PR, null, pull.deps(), { record }))).toContain("held by quest:active");
		expect(nonces(pull)).toEqual([]);
		expect(record.hold).toBeNull();
		expect((await take(PR, null, pull.deps(), { record: memory(), ended }))!.token).toBe("LabeledEvent_2");
	});

	test("a stale record is dropped, and the PR taken afresh", async () => {
		const pull = new FakePull();
		const record = memory();
		await take(PR, null, pull.deps(), { record });
		expect((await take(PR, null, pull.deps(), { record }))!.token).toBe("LabeledEvent_1");
		pull.labels = [];
		expect((await take(PR, null, pull.deps(), { record }))!.token).toBe("LabeledEvent_2");
		pull.labels = [];
		pull.label("quest:active");
		expect(await refused(take(PR, null, pull.deps(), { record }))).toContain("held by quest:active");
		expect(record.hold).toBeNull();
	});

	test("in any order of requests, at most one session holds the PR, and no takeover removes its label", async () => {
		const outcomes = new Set<string>();
		for (let seed = 1; seed <= 600; seed++) {
			let state = seed;
			const random = (below: number) => {
				state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
				return (state >>> 8) % below;
			};
			const pull = new FakePull();
			const abandoned = seed % 2 === 0;
			if (abandoned) pull.comment(holdClaim(`${pull.label("quest:active")}.gone`));
			const waiting: { name: string; go: () => void }[] = [];
			const turn = (name: string) => new Promise<void>((go) => waiting.push({ name, go }));
			/** Requests reach GitHub one at a time, in an order the seed picks, but for when a session's parallel ones arrive. */
			const deps = (name: string) => {
				const own = pull.deps();
				const { fetch } = own;
				own.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
					await turn(name);
					return fetch(input, init);
				}) as typeof globalThis.fetch;
				return own;
			};
			// Only the abandoned hold's session is ever proven ended.
			const gone: HoldEnds = async (holds) =>
				holds.map(({ key }) => (key === "LabeledEvent_1" ? { ended: session } : { unknown: "it may be live" }));
			const holding = new Set<string>();
			let wins = 0;
			const work = async (name: string) => {
				const own = deps(name);
				for (let step = random(4) * 8; step > 0; step--) await turn(name);
				const hold = await take(PR, null, own, abandoned ? { ended: gone } : {}).catch((error: unknown) => {
					if (!(error instanceof Refusal)) throw error;
					return null;
				});
				if (hold === null) return;
				wins++;
				holding.add(name);
				expect([...holding]).toEqual([name]);
				for (let step = random(6); step > 0; step--) {
					await turn(name);
					expect(pull.labels).toEqual(["quest:active"]);
					expect(pull.events.at(-1)!.id).toBe(hold.token);
				}
				holding.delete(name);
				await release(PR, hold.token, own);
			};
			const running = new Set(["a", "b", "c"]);
			const sessions = Promise.all([...running].map((name) => work(name).finally(() => running.delete(name))));
			sessions.catch(() => {});
			// Half the seeds mix requests evenly; in the rest a session may run on alone, so another's lands long after its reads.
			const longest = seed % 4 < 2 ? 1 : 16;
			let ahead = "";
			let burst = 0;
			while (running.size > 0) {
				await new Promise((go) => setImmediate(go));
				// Picking before every session has a request in would let this host's speed decide who gets ahead.
				if (running.size === 0 || [...running].some((name) => !waiting.some((request) => request.name === name)))
					continue;
				waiting.sort((a, b) => a.name.localeCompare(b.name));
				if (burst-- <= 0 || !waiting.some(({ name }) => name === ahead)) {
					ahead = waiting[random(waiting.length)]!.name;
					burst = random(longest);
				}
				const own = waiting.filter(({ name }) => name === ahead);
				const next = own[random(own.length)]!;
				waiting.splice(waiting.indexOf(next), 1);
				next.go();
			}
			await sessions;
			expect(pull.comments).toEqual([]);
			outcomes.add(`${abandoned} ${wins} ${pull.labels.length}`);
		}
		expect([...outcomes].sort()).toEqual(["false 1 0", "false 2 0", "false 3 0", "true 1 0"]);
	});

	describe("through the CLI", () => {
		const run = async (pull: FakePull, id: string, ...args: string[]) => {
			let [stdout, stderr] = ["", ""];
			stubEnv("GH_TOKEN", "token");
			// Antigravity: no process ends with the session, and no ingest server is configured.
			stubEnv("ANTIGRAVITY_CONVERSATION_ID", id);
			stubGlobal("fetch", pull.deps().fetch);
			try {
				const code = await main(["pr", ...args], {
					stdout: (text) => {
						stdout += text;
					},
					stderr: (text) => {
						stderr += text;
					},
				});
				return { code, stdout, stderr };
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		};
		const stored = (id: string) =>
			sessionRecord(process.env, PR, { harness: "agy", session: id, pid: null })!.read()?.token ?? null;

		test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"a read-only state directory requires the printed token and warns",
			async () => {
				const pull = new FakePull();
				const dir = tempDir();
				chmodSync(dir, 0o500);
				try {
					const invoke = (...args: string[]) => {
						stubEnv("XDG_STATE_HOME", dir);
						return run(pull, "readonly", ...args);
					};
					const held = await invoke("hold", URL_);
					expect(held).toMatchObject({ code: 0, stdout: "LabeledEvent_1\n" });
					expect(held.stderr).toContain("pass --token");
					const token = held.stdout.trim();
					expect(await invoke("handoff", URL_, "--token", token)).toMatchObject({ code: 0, stdout: held.stdout });
					expect(await invoke("release", URL_, "--token", token)).toMatchObject({ code: 0 });
					expect(pull.labels).toEqual([]);
				} finally {
					chmodSync(dir, 0o700);
				}
			},
		);

		test("a session's hold is found without its token by ready, land, and release", async () => {
			const pull = new FakePull();
			pull.draft = true;
			pull.body = "Summary.\n\n## Waiting\n\n- [x] Maintainer: keep x?";
			expect(await run(pull, "one", "hold", URL_)).toMatchObject({ code: 0, stdout: "LabeledEvent_1\n" });
			expect(stored("one")).toBe("LabeledEvent_1");
			for (const args of [
				["ready", URL_],
				["land", URL_, HEAD],
				["release", URL_],
			])
				expect(await run(pull, "two", ...args)).toMatchObject({ code: 3 });
			expect(await run(pull, "one", "ready", URL_, "--keep-hold")).toMatchObject({ stdout: "LabeledEvent_1\n" });
			expect(pull.labels).toEqual(["quest:active", "quest:awaiting-pick"]);
			expect(pull.body).toBe("Summary.");
			expect(await run(pull, "one", "land", URL_, "9".repeat(40))).toMatchObject({ code: 3 });
			expect(stored("one")).toBe("LabeledEvent_1");

			const landed = await run(pull, "one", "land", URL_, HEAD);
			expect(landed).toMatchObject({ code: 0, stdout: `armed ${HEAD}\n` });
			expect(landed.stderr).toContain("released this session's hold");
			expect(pull.labels).toEqual([]);
			expect(pull.comments).toEqual([]);
			expect(stored("one")).toBeNull();

			expect(await run(pull, "one", "hold", URL_)).toMatchObject({ code: 0 });
			expect(await run(pull, "one", "release", URL_)).toMatchObject({ code: 0, stdout: "released quest:active\n" });
			expect(await run(pull, "one", "release", URL_)).toMatchObject({ code: 3 });
		});

		test("a handed-off hold answers only to its token, even for the session itself", async () => {
			const pull = new FakePull();
			expect(await run(pull, "one", "handoff", URL_)).toMatchObject({ code: 3 });
			await run(pull, "one", "hold", URL_);
			for (let i = 0; i < 2; i++)
				expect(await run(pull, "one", "handoff", URL_)).toMatchObject({ code: 0, stdout: "LabeledEvent_1\n" });
			expect(await run(pull, "one", "land", URL_, HEAD)).toMatchObject({ code: 3 });
			// A sub-agent's commands carry its parent's session, whose own commands must still not act on the hold.
			expect(await run(pull, "one", "hold", URL_, "--token", "LabeledEvent_1")).toMatchObject({ code: 0 });
			expect(await run(pull, "one", "land", URL_, HEAD)).toMatchObject({ code: 3 });
			expect(await run(pull, "two", "hold", URL_, "--token", "LabeledEvent_1")).toMatchObject({ code: 0 });
			expect(await run(pull, "two", "release", URL_)).toMatchObject({ code: 0 });
			expect(pull.labels).toEqual([]);
		});

		test("landing a draft this session holds asks for ready first", async () => {
			const pull = new FakePull();
			pull.draft = true;
			await run(pull, "one", "hold", URL_, "--takeover=starter");
			const landed = await run(pull, "one", "land", URL_, HEAD);
			expect(landed).toMatchObject({ code: 3 });
			expect(landed.stderr).toContain(`run quest pr ready ${URL_}`);
			expect(pull.labels).toEqual(["quest:active"]);
		});
	});
});

describe("pr hold --checkpoint", () => {
	/** A held PR whose branch is checked out with `hook` as its pre-push hook, and one new file staged. */
	function work(hook: string | null = null) {
		const bare = upstream();
		const dir = clone(UPSTREAM, { [UPSTREAM]: bare });
		const pull = new FakePull();
		git(dir, "switch", "-q", "-c", pull.branch);
		pull.head = commit(dir, { "a.txt": "a\n" });
		git(dir, "push", "-q", "origin", pull.branch);
		if (hook !== null) writeFileSync(join(dir, ".git", "hooks", "pre-push"), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
		mkdirSync(join(dir, ".tmp"));
		writeFileSync(join(dir, ".tmp", "notes"), "scratch\n");
		writeFileSync(join(dir, "b.txt"), "b\n");
		git(dir, "add", "b.txt");
		const run = (waiting: string, token: string | null = pull.label("quest:active") ?? null) =>
			checkpoint(dir, PR, token, waiting, pull.deps(), { remote: "origin", takeover: false });
		return { bare, dir, pull, run };
	}

	test.each([true, false])("CLI checkpoints a starter or the session's own hold (starter: %s)", async (starter) => {
		const { dir, pull } = work();
		pull.draft = starter;
		stubEnv("GH_TOKEN", "token");
		stubEnv("ANTIGRAVITY_CONVERSATION_ID", "checkpoint");
		stubGlobal("fetch", pull.deps().fetch);
		const out: Output = { stdout: () => {}, stderr: () => {} };
		const args = ["--root", dir, "pr", "hold", URL_];
		try {
			const record = sessionRecord(process.env, PR)!;
			if (starter) args.push("--takeover=starter");
			else {
				expect(await main(args, out)).toBe(0);
				expect(record.read()?.token).toBe("LabeledEvent_1");
			}
			expect(await main([...args, "--checkpoint", "stuck"], out)).toBe(0);
			expect(pull.body).toContain("- Maintainer: stuck");
			expect(pull.labels).toEqual([]);
			expect(record.read()).toBeNull();
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("commits all but .tmp, drafts, pushes, records the wait, and gives up the hold", async () => {
		const { bare, dir, pull, run } = work();
		expect(await run("which retry policy?")).toEqual({ commit: "created", push: "pushed", output: "" });
		expect(tip(bare, pull.branch)).toBe(git(dir, "rev-parse", "HEAD"));
		expect(git(dir, "show", "--name-only", "--format=", "HEAD")).toBe("b.txt");
		expect(pull.draft).toBe(true);
		expect(pull.body).toBe("Summary.\n\n## Waiting\n\n- Maintainer: which retry policy?\n");
		expect(pull.labels).toEqual([]);
	});

	test("commits the whole checkout from a subdirectory, where .gitignore lists .tmp", async () => {
		const { dir, pull } = work();
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, ".gitignore"), "/.tmp/\n");
		git(dir, "add", ".gitignore");
		writeFileSync(join(dir, "a.txt"), "edited\n");
		const token = pull.label("quest:active")!;
		await checkpoint(join(dir, "sub"), PR, token, "stuck", pull.deps(), { remote: "origin", takeover: false });
		expect(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n")).toEqual([".gitignore", "a.txt", "b.txt"]);
	});

	test("refuses an untracked file, naming it, until it is added or ignored", async () => {
		const { dir, pull, run } = work();
		writeFileSync(join(dir, ".env.local"), "TOKEN=x\n");
		expect(await refused(run("stuck"))).toEndWith("before a checkpoint: .env.local");
		expect(git(dir, "rev-parse", "HEAD")).toBe(pull.head);
		expect(pull.writes).toEqual([]);
	});

	test("without a hold, turns auto-merge off before pushing, and leaves a PR its queue is testing alone", async () => {
		const armed = work();
		armed.pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
		await armed.run("stuck", null);
		expect(armed.pull.autoMerge).toBeNull();
		const testing = work();
		testing.pull.queueEntry = { state: "AWAITING_CHECKS" };
		expect(await refused(testing.run("stuck", null))).toContain("is testing in the merge queue");
		expect(testing.pull.writes).toEqual([]);
		expect(git(testing.dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("passes over a failed check once, never a secret, and says so in the wait", async () => {
		const failed = work(
			'[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "Permissions policy violation: unload is not allowed in this document." >&2; echo "lint failed" >&2; exit 1; }',
		);
		expect(await failed.run("moq-dev/moq: a release")).toMatchObject({ push: "skipped" });
		expect(failed.pull.body).toContain("- moq-dev/moq: a release (pushed with QUEST_DRAFT_CHECKPOINT=1");
		expect(tip(failed.bare, failed.pull.branch)).toBe(git(failed.dir, "rev-parse", "HEAD"));
		const secret = work('[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "check: secret found" >&2; exit 1; }');
		expect(await secret.run("stuck")).toMatchObject({
			push: "blocked",
			output: expect.stringContaining("secret found"),
		});
		expect(tip(secret.bare, secret.pull.branch)).toBe(secret.pull.head);
		expect(secret.pull.body).toContain("push blocked, so commit");
		expect(secret.pull.labels).toEqual([]);
	});

	test("a refused commit still drafts, records why, and gives up the hold", async () => {
		const { dir, pull, run } = work();
		writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n", {
			mode: 0o755,
		});
		expect(await run("stuck")).toEqual({ commit: "refused", push: "none", output: "lint failed" });
		expect(pull.draft).toBe(true);
		expect(pull.body).toContain("- Maintainer: stuck (commit refused, so its changes are only in the worktree)");
		expect(pull.labels).toEqual([]);
		expect(git(dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("refuses another session's PR and a checkout of other work, writing nothing", async () => {
		const { dir, pull, run } = work();
		pull.label("quest:active");
		expect(await refused(run("stuck", null))).toContain("quest:active");
		git(dir, "switch", "-q", "--detach", "origin/main");
		pull.labels = [];
		expect(await refused(run("stuck"))).toContain(`is not ${pull.branch}`);
		pull.labels = [];
		// Any repository but the head's own, another fork included, would take the push and leave the PR without it.
		pull.fork = true;
		for (const url of [UPSTREAM, UPSTREAM.replace("example", "other")]) {
			git(dir, "remote", "set-url", "origin", url);
			expect(await refused(run("stuck", null))).toContain("head repository");
		}
		expect(pull.writes).toEqual([]);
		expect(git(dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("refuses an unresolved merge, whose conflict markers it would commit", async () => {
		const { dir, pull, run } = work();
		git(dir, "switch", "-q", "-c", "side", "origin/main");
		commit(dir, { "a.txt": "other\n" });
		git(dir, "switch", "-q", pull.branch);
		expect(() => git(dir, "merge", "-q", "side")).toThrow();
		expect(await refused(run("which side wins?"))).toContain("resolve the merge conflicts in a.txt");
		expect(git(dir, "rev-parse", "HEAD")).toBe(pull.head);
		expect(pull.writes).toEqual([]);
	});
});

describe("ready", () => {
	test("checks committed objects against the stacked base even after a local quest deletion", async () => {
		const dir = repository();
		const pull = new FakePull();
		const path = `${pull.branch}.md`;
		const goal = "## Goal\n\nWork.\n";
		const quest = `# [S] Example\n\n${goal}\n## Closes\n\n- [#9](https://github.com/example/project/issues/9)\n`;
		commit(dir, { "quest/README.md": `# Project\n\n${goal}`, "quest/m0/README.md": `# First\n\n${goal}` });
		pull.baseRef = "stack";
		git(dir, "switch", "-c", pull.baseRef);
		pull.base = commit(dir, { [path]: quest });
		git(dir, "switch", "-c", pull.branch);
		pull.head = commit(dir, {});
		git(dir, "rm", path);
		const check = realCheck(dir);
		const writes = new GitHubWrites(pull.deps(), (head) => check({ ...head, remote: dir }));
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		for (const held of [false, true]) {
			const token = held ? pull.label("quest:active")! : null;
			const reason = await refused(writes.ready(PR, token));
			expect(reason).toContain(`${URL_} head ${pull.head} fails quest check against stack`);
			expect(reason).toContain("neither deletes nor edits");
			if (token) expect(reason).toContain(`as token ${token}`);
			expect(pull.writes).toEqual([]);
		}
		const token = pull.events[0].id;
		pull.head = commit(dir, { [path]: quest.replace("Work.", "Remainder.") });
		pull.body = "Fixes #9";
		expect(await refused(writes.ready(PR, token))).toContain("survives the merge");
		expect(pull.writes).toEqual([]);
		pull.body = "Summary.";
		await writes.ready(PR, token);
		expect(pull.draft).toBe(false);
		pull.head = commit(dir, { [path]: null });
		pull.draft = true;
		await writes.ready(PR, token);
		expect(pull.draft).toBe(false);
	});

	test("ready and merge check against the live base tip when GitHub's recorded base lags it", async () => {
		const dir = repository();
		const pull = new FakePull();
		const path = `${pull.branch}.md`;
		const quest = "# [S] Example\n\n## Goal\n\nWork.\n";
		pull.base = commit(dir, {
			"quest/README.md": "# Project\n\n## Goal\n\nWork.\n",
			"quest/m0/README.md": "# First\n\n## Goal\n\nWork.\n",
			[path]: quest,
		});
		// Unlike the deleted quest, so Git pairs neither with it as a rename.
		const added = (name: string) => `# [L] ${name}\n\n## Goal\n\n${`Something else for ${name}.\n`.repeat(20)}`;
		// A longer ref that `git ls-remote` also matches.
		git(dir, "branch", "a/refs/heads/main");
		commit(dir, { "quest/m0/landed.md": added("landed") });
		git(dir, "switch", "-q", "-c", pull.branch);
		pull.head = commit(dir, { [path]: null });
		pull.draft = true;
		const check = (head: landedModule.LandingHead) => realCheck(dir)({ ...head, remote: dir });
		await finish(PR, null, pull.deps(), check);
		expect(pull.draft).toBe(false);
		await land(PR, { sha: pull.head, check }, pull.deps());
		// A quest the head itself adds is still refused.
		pull.autoMerge = null;
		pull.head = commit(dir, { "quest/m0/new.md": added("new") });
		const reason = await refused(land(PR, { sha: pull.head, check }, pull.deps()));
		expect(reason).toContain("quest/m0/new.md: branch");
		expect(reason).not.toContain("quest/m0/landed.md");
	});

	test.each(["feature", "quest-plan/x", "quest-import/x", "quest/m0/absent"])(
		"allows %s without editing a quest",
		async (branch) => {
			const dir = repository();
			const pull = new FakePull();
			pull.branch = branch;
			pull.draft = true;
			pull.base = commit(dir, { "quest/README.md": "# Project\n\n## Goal\n\nWork.\n" });
			pull.head = commit(dir, {});
			await finish(PR, null, pull.deps(), (head) => realCheck(dir)({ ...head, remote: dir }));
			expect(pull.draft).toBe(false);
		},
	);

	test.each([{ head: FORK }, { base: FORK }, { baseRef: "release" }, { branch: "quest/other" }, { body: "Fixes #9" }])(
		"refuses changed inputs %j before writing",
		async (change) => {
			const pull = new FakePull();
			pull.draft = true;
			const reason = await refused(
				finish(PR, null, pull.deps(), async () => {
					Object.assign(pull, change);
					return [];
				}),
			);
			expect(reason).toContain("during quest check");
			expect(pull.writes).toEqual([]);
		},
	);

	test("uses the latest body and draft state after checking", async () => {
		const pull = new FakePull();
		pull.draft = true;
		await finish(PR, pull.label("quest:active")!, pull.deps(), async () => {
			pull.body = "Updated.\n\n## Waiting\n\n- [x] Pick one.";
			pull.draft = false;
			return [];
		});
		expect(pull.body.trim()).toBe("Updated.");
		expect(pull.writes).toEqual(["add quest:awaiting-pick", "edit body"]);
	});

	test("drops the Waiting section and marks the draft ready, keeping the hold", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. [x] Pick one.\n\n## Validation\n\nTests pass.";
		const hold = await take(PR, null, pull.deps());
		expect(await finish(PR, hold!.token, pull.deps(), clean)).toEqual({ hold, cleared: true });
		expect(pull.body).toBe("Summary.\n\n## Validation\n\nTests pass.");
		expect(pull.draft).toBe(false);
		expect(pull.labels).toEqual(["quest:active", "quest:awaiting-pick"]);
		expect(pull.writes.slice(-3)).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick", "edit body"]);
	});

	test.each(["markPullRequestReadyForReview", "createLabel", "addLabelsToLabelable", "updatePullRequest"])(
		"a failure at %s, then a retry, still leaves the PR for a pick",
		async (step) => {
			const pull = new FakePull();
			pull.draft = true;
			pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
			const { token } = (await take(PR, null, pull.deps()))!;
			const unpicked = () => land(PR, { sha: pull.head, auto: true, check: clean }, pull.deps());
			pull.before[step] = () => {
				throw new Error("GitHub fell over");
			};
			await expect(finish(PR, token, pull.deps(), clean)).rejects.toThrow("GitHub fell over");
			// Whatever landed, the section or the label still says a person picks it.
			expect(pull.body).toContain("## Waiting");
			pull.before = {};
			await finish(PR, token, pull.deps(), clean);
			// The session stopped before it released its hold, so it runs quest pr ready once more.
			expect(await finish(PR, token, pull.deps(), clean)).toMatchObject({ cleared: false });
			await release(PR, token, pull.deps());
			expect(pull.body).toBe("Summary.");
			expect(await refused(unpicked())).toContain("quest:awaiting-pick");

			// A push, such as a conflict's merge, confirms nothing.
			pull.head = "9".repeat(40);
			expect(await refused(unpicked())).toContain("quest:awaiting-pick");
			// Nor does a coordinator's pick, which `quest pr land --auto` makes.
			const pick = { head: pull.head, method: null, direct: false };
			const auto = new GitHubWrites(pull.deps(), clean).pick(PR, pick, { auto: true });
			expect(await refused(auto)).toContain("without --auto");
			expect(pull.autoMerge).toBeNull();
			pull.labels = [];
			expect(await unpicked()).toMatchObject({ outcome: "armed" });
		},
	);

	test("a checked-off ## Waiting section still needs a person's pick, before quest pr ready labels it", async () => {
		const pull = new FakePull();
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		const request = { sha: pull.head, check: clean };
		expect(await refused(land(PR, { ...request, auto: true }, pull.deps()))).toContain("## Waiting");
		expect(pull.autoMerge).toBeNull();
		expect(await land(PR, request, pull.deps())).toMatchObject({ outcome: "armed" });
	});

	test("quest pr land removes quest:awaiting-pick once it lands the PR, and only warns when it cannot", async () => {
		for (const fails of [false, true]) {
			const pull = new FakePull();
			pull.pickLabelId = "P";
			pull.label("quest:awaiting-pick");
			if (fails)
				pull.before.removeLabelsFromLabelable = () => {
					throw new Error("no");
				};
			const warnings: string[] = [];
			const receipt = await land(PR, { sha: HEAD, check: clean }, pull.deps(warnings));
			expect(receipt).toEqual({ head: HEAD, outcome: "armed" });
			expect(pull.labels).toEqual(fails ? ["quest:awaiting-pick"] : []);
			expect(warnings).toEqual(
				fails ? [`${URL_} was picked, but quest:awaiting-pick is still on it: GitHub GraphQL error: no`] : [],
			);
		}
	});

	test("quest:awaiting-pick stays when the landing is refused, and is no hold", async () => {
		const pull = new FakePull();
		pull.pickLabelId = "P";
		pull.label("quest:awaiting-pick");
		expect(await refused(land(PR, { sha: FORK, check: clean }, pull.deps()))).toContain("head moved");
		expect(pull.labels).toEqual(["quest:awaiting-pick"]);
		const hold = await take(PR, null, pull.deps());
		await release(PR, hold!.token, pull.deps());
		expect(pull.labels).toEqual(["quest:awaiting-pick"]);
	});

	test("dropping Waiting keeps an edit another session made just before the write", async () => {
		const pull = new FakePull();
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		pull.before.updatePullRequest = () => {
			pull.before = {};
			pull.edit(`${pull.body}\n\n## Decisions\n\n- Agent: kept x`);
		};
		await finish(PR, pull.label("quest:active")!, pull.deps(), clean);
		expect(pull.body).toBe("Summary.\n\n## Decisions\n\n- Agent: kept x");
	});

	test("a draft its starter holds without a token loses its settled Waiting section too", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. [x] Pick one.";
		expect(await finish(PR, null, pull.deps(), clean)).toEqual({ hold: null, cleared: true });
		expect(pull.draft).toBe(false);
		expect(pull.body).toBe("Summary.");
		expect(pull.writes).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick", "edit body"]);
	});

	test("refuses, writing nothing, while a maintainer item is open, and drops one another party had", async () => {
		const pull = new FakePull();
		pull.draft = true;
		const token = pull.label("quest:active")!;
		for (const open of [
			"- Maintainer: pick one.",
			"- maintainer: keep it?",
			"- [ ] Maintainer (action): press it.",
			"Ask whether to keep x.",
		]) {
			pull.body = `Summary.\n\n## Waiting\n\n- [x] Maintainer: settled.\n${open.startsWith("-") ? open : `\n- ${open}`}`;
			const message = await refused(finish(PR, token, pull.deps(), clean));
			expect(message).toContain(open.replace(/^- (\[ \] )?/, ""));
			expect(message).not.toContain("settled.\n-");
		}
		expect(pull.draft).toBe(true);
		expect(pull.writes).toEqual([]);
		// One added while the head was checked counts too.
		pull.body = "Summary.";
		const late = finish(PR, token, pull.deps(), async () => {
			pull.body = "Summary.\n\n## Waiting\n\n- Maintainer: wait.";
			return [];
		});
		expect(await refused(late)).toContain("Maintainer: wait.");
		expect(pull.writes).toEqual([]);
		pull.body = "Summary.\n\n## Waiting\n\n- example/other: it releases.";
		expect(await finish(PR, token, pull.deps(), clean)).toMatchObject({ cleared: true });
	});

	test("without a token, refuses while a session holds it", async () => {
		const pull = new FakePull();
		await take(PR, null, pull.deps());
		pull.draft = true;
		const writes = pull.writes.length;
		expect(await refused(finish(PR, null, pull.deps(), clean))).toContain("is held by quest:active");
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

	test("refuses a head that failed a check, though not over a pending one or the queue's own", async () => {
		const pull = new FakePull();
		const run = (name: string, conclusion: string | null) => ({
			__typename: "CheckRun",
			databaseId: 1,
			name,
			status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
			conclusion,
			detailsUrl: "https://ci.example/1",
			checkSuite: { app: { databaseId: 15368 } },
		});
		pull.checks = [run("Check", "FAILURE")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head ${HEAD} failed a check: Check (https://ci.example/1)`,
		);
		expect(pull.writes).toEqual([]);
		// The own queue's check reports a dropped pick, not the head, so it never blocks a requeue.
		pull.checks = [run("Lint", null), run("quest queue", "FAILURE")];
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
		expect(await refused(land(PR, { sha: HEAD, method: "merge", direct: true, check: clean }, pull.deps()))).toContain(
			"Maintainer decision: late.",
		);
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
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain("is merged");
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

	for (const auto of [false, true])
		test(`merge queues a ${auto ? "coordinator" : "manual"} pick through an offline flush`, async () => {
			const pull = new FakePull();
			pull.queue = true;
			pull.mergeState = "CLEAN";
			stubEnv("GH_TOKEN", "token");
			stubEnv("XDG_STATE_HOME", tempDir());
			stubEnv("QUEST_INGEST_URL", "https://example.org");
			stubEnv("QUEST_INGEST_TOKEN", "test");
			stubGlobal("fetch", pull.deps().fetch);
			try {
				const code = await main(["pr", "land", URL_, HEAD, ...(auto ? ["--auto"] : [])], {
					stdout: () => undefined,
					stderr: () => undefined,
				});
				expect(code).toBe(0);
				const sent: unknown[] = [];
				const deps = {
					env: process.env,
					now: Date.now,
					fetch: (async (input: string, init?: RequestInit) => {
						if (input === "https://example.org/ingest/repositories")
							return Response.json({ repositories: ["example/renamed"] });
						expect(input).toBe("https://example.org/ingest/merges");
						sent.push(parseMerges(JSON.parse(String(init?.body))));
						if (sent.length === 1) throw new Error("offline");
						return Response.json({});
					}) as typeof fetch,
				};
				await expect(flushReviews(deps)).rejects.toThrow("offline");
				await flushReviews(deps);
				await flushReviews(deps);
				expect(sent).toHaveLength(2);
				expect(sent[1]).toEqual(sent[0]);
				expect(sent[0]).toEqual({
					repositoryId: 123,
					picks: [
						{
							repository: "example/renamed",
							number: 7,
							head: HEAD,
							mode: auto ? "auto_merge" : "manual",
							at: expect.any(String),
							rulesVersion: "dev",
						},
					],
				});
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		});

	test("--direct explicitly permits a clean merge with auto-merge off", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = "CLEAN";
		stubEnv("GH_TOKEN", "token");
		stubEnv("QUEST_INGEST_URL", "https://example.org");
		stubEnv("QUEST_INGEST_TOKEN", "");
		stubGlobal("fetch", pull.deps().fetch);
		try {
			let stdout = "";
			expect(
				await main(["pr", "land", URL_, HEAD, "--direct"], {
					stdout: (text) => {
						stdout += text;
					},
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
				expect(await refused(land(PR, { sha: HEAD, method: named, check: clean }, pull.deps()))).toContain(refusal);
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
				expect(gated.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} ${signal} Quest-Land-Head: ${HEAD}`);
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
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`, `mergePullRequest ${HEAD} SQUASH`]);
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
		const out: Output = {
			stdout: () => undefined,
			stderr: (text) => {
				stderr += text;
			},
		};
		return { code: await main(args, out), stderr };
	}

	test.each([
		[["pr", "ready"], "missing required argument 'pr'"],
		[["pr", "land", URL_], "pass the full 40-character SHA"],
		[["pr", "land", URL_, "--land", "abc"], "pass the full 40-character SHA"],
		[["pr", "land", URL_, HEAD, "--land", HEAD], "pass the SHA once"],
		[["pr", "hold", URL_, "--takeover=anyone"], "Allowed choices are starter, ended"],
		[["pr", "hold", URL_, "--takeover=ended", "--token", "x"], "cannot be used with option"],
		[["pr", "hold", "https://example.com/pull/1"], "expected a GitHub pull request URL"],
	])("%j is a usage error", async (args, message) => {
		const result = await cli(...args);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain(message);
	});

	test("--squash and --rebase conflict", async () => {
		expect((await cli("pr", "land", URL_, HEAD, "--squash", "--rebase")).code).toBe(2);
	});
});

// process.stdout.write returns a boolean; printing the token once made it the exit code.
test("iterate and release exit 0 when stdout returns a value", async () => {
	const pull = new FakePull();
	stubEnv("GH_TOKEN", "token");
	stubGlobal("fetch", pull.deps().fetch);
	try {
		let stdout = "";
		const out = {
			stdout: (text: string) => {
				stdout += text;
				return true;
			},
			stderr: () => true,
		} as Output;
		expect(await main(["pr", "hold", URL_], out)).toBe(0);
		const token = stdout.trim();
		expect(pull.labels).toEqual(["quest:active"]);
		expect(await main(["pr", "release", URL_, "--token", token], out)).toBe(0);
		expect(pull.labels).toEqual([]);
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

/** The quest a `--base` claim's PR from `quest/m0/example` retires on `main`, and what GitHub holds around it. */
class Retirements {
	static readonly QUEST = "quest/m0/example.md";
	static readonly BRANCH = "retire/quest/m0/example";
	static readonly TRUNK = "1".repeat(40);
	/** Open PRs, as REST lists them. */
	open: ObjectValue[] = [];
	/** Branch tips by name. */
	refs = new Map<string, string>();
	/** Whether the default branch still has the quest. */
	present = true;
	/** The quest's path in the repository, which a quest tree below the root prefixes with its directory. */
	quest = Retirements.QUEST;
	/** The rest of the default branch's tree, as `git/trees?recursive=1` lists it. */
	others = ["quest/README.md", "src/a.ts"];
	/** The files `main...retire/quest/m0/example`, and so its open PR, changes. */
	files: ObjectValue[] = [{ filename: Retirements.QUEST, status: "removed" }];
	/** Another run's commit, which takes the branch between this one's read and its write. */
	racer?: string;
	/** Whether GitHub lists open PRs yet; it may not right after one opens. */
	listed = true;

	constructor(private readonly pull: FakePull) {
		pull.git = (url, init) => this.route(url, init ?? {});
	}

	async route(url: URL, init: RequestInit): Promise<Response | undefined> {
		const method = init.method ?? (init.body ? "POST" : "GET");
		const body = init.body ? (JSON.parse(String(init.body)) as ObjectValue) : {};
		const path = url.pathname.replace("/repos/example/project", "");
		const writes = this.pull.writes;
		if (path === "/pulls" && method === "GET") {
			const [owner, branch] = url.searchParams.get("head")!.split(":");
			const base = url.searchParams.get("base");
			const listed = this.listed ? this.open : [];
			return Response.json(
				listed.filter(
					(pull) => owner === "example" && object(pull.head).ref === branch && object(pull.base).ref === base,
				),
			);
		}
		const numbered = /^\/pulls\/(\d+)$/.exec(path);
		if (numbered && Number(numbered[1]) !== 7) {
			const number = Number(numbered[1]);
			const found = this.open.find((pull) => pull.number === number);
			if (method === "PATCH") {
				found!.body = body.body;
				writes.push(`edit #${number}`);
			}
			return Response.json(found);
		}
		if (path === `/git/ref/heads/${Retirements.BRANCH}`) {
			const sha = this.refs.get(Retirements.BRANCH);
			return sha === undefined ? Response.json({}, { status: 404 }) : Response.json({ object: { sha } });
		}
		const tip = this.refs.get(Retirements.BRANCH);
		if (path === `/compare/main...${Retirements.BRANCH}` || (tip !== undefined && path === `/compare/main...${tip}`))
			return Response.json({ files: this.files });
		if (path === "/commits/main")
			return Response.json({ sha: Retirements.TRUNK, commit: { tree: { sha: "2".repeat(40) } } });
		if (path === `/git/trees/${Retirements.TRUNK}` && url.searchParams.get("recursive") === "1") {
			const files = [...this.others, ...(this.present ? [this.quest] : [])];
			return Response.json({
				sha: "2".repeat(40),
				tree: files.map((file) => ({ path: file, type: "blob" })),
				truncated: false,
			});
		}
		if (path === "/git/trees") {
			writes.push(`tree ${JSON.stringify(body)}`);
			return Response.json({ sha: "3".repeat(40) }, { status: 201 });
		}
		if (path === "/git/commits") {
			writes.push(`commit ${JSON.stringify(body)}`);
			return Response.json({ sha: "4".repeat(40) }, { status: 201 });
		}
		if (path === "/git/refs") {
			if (this.racer !== undefined) this.refs.set(Retirements.BRANCH, this.racer);
			if (this.refs.has(Retirements.BRANCH))
				return Response.json({ message: "Reference already exists" }, { status: 422 });
			writes.push(`ref ${String(body.ref)} ${String(body.sha)}`);
			this.refs.set(String(body.ref).replace("refs/heads/", ""), String(body.sha));
			return Response.json({}, { status: 201 });
		}
		if (path === "/pulls" && method === "POST") {
			writes.push(`open ${String(body.head)} into ${String(body.base)}`);
			const opened = {
				number: 8,
				html_url: "https://github.com/example/project/pull/8",
				head: { ref: body.head, sha: this.refs.get(String(body.head)) },
				base: { ref: body.base },
				body: body.body,
				created_at: "2026-10-21T12:00:00Z",
			};
			this.open.push(opened);
			return Response.json(opened, { status: 201 });
		}
		return undefined;
	}
}

describe("merge --land of a --base claim", () => {
	const merge = (pull: FakePull) => land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
	const ARM = `enablePullRequestAutoMerge ${HEAD} MERGE`;
	const link = `https://github.com/example/project/blob/main/${Retirements.QUEST}`;

	test("a blocked retirement refuses the backport before writing to GitHub", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		new Retirements(pull);
		await expect(
			land(
				PR,
				{
					sha: HEAD,
					check: async (head) =>
						head.retire === Retirements.QUEST && head.sha === Retirements.TRUNK
							? [{ path: "quest/m0/other.md", line: 3, message: "link does not resolve" }]
							: [],
				},
				pull.deps(),
			),
		).rejects.toThrow("link does not resolve");
		expect(pull.writes).toEqual([]);
	});

	test("a release PR writes nothing when preflight refuses to land", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		new Retirements(pull);
		pull.allowAutoMerge = false;
		await expect(merge(pull)).rejects.toThrow("auto-merge disabled");
		expect(pull.writes).toEqual([]);
		pull.allowAutoMerge = true;
		pull.comparison = "diverged";
		await expect(merge(pull)).rejects.toThrow("does not contain release");
		expect(pull.writes).toEqual([]);
	});

	test("a release PR opens its quest's deletion-only retirement PR on main first, and reuses it on a retry", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		await merge(pull);
		const tree = { path: Retirements.QUEST, mode: "100644", type: "blob", sha: null };
		const commit = {
			message: `chore(quest): retire ${Retirements.QUEST}`,
			tree: "3".repeat(40),
			parents: [Retirements.TRUNK],
		};
		expect(pull.writes).toEqual([
			`tree ${JSON.stringify({ base_tree: "2".repeat(40), tree: [tree] })}`,
			`commit ${JSON.stringify(commit)}`,
			`ref refs/heads/${Retirements.BRANCH} ${"4".repeat(40)}`,
			`open ${Retirements.BRANCH} into main`,
			// The claim is visible as an open PR before the release PR is armed to land.
			ARM,
		]);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "release"));
		// A retry, as after auto-merge was disarmed, finds the open retirement PR naming this PR, and writes no more to it.
		pull.autoMerge = null;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
		// One naming an earlier, abandoned PR from the branch is pointed at this one.
		github.open[0]!.body = retirementBody(
			link,
			Retirements.QUEST,
			"https://github.com/example/project/pull/3",
			"release",
		);
		pull.autoMerge = null;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual(["edit #8", ARM]);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "release"));
		// Retargeted to another release branch, this PR's retry names that base instead.
		pull.baseRef = "stable";
		pull.autoMerge = null;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual(["edit #8", ARM]);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "stable"));
	});

	test("a retirement PR closes the issues its quest owned, since the release PR cannot", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		pull.questText += "\n## Closes\n\n- [#3](https://github.com/example/project/issues/3)\n";
		const github = new Retirements(pull);
		await merge(pull);
		expect(github.open[0]!.body).toBe(retirementBody(link, Retirements.QUEST, URL_, "release", ["example/project#3"]));
	});

	test("a release PR reuses an open retirement PR only while it just deletes the quest", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		await merge(pull);
		// Someone pushed more to the retirement branch since it opened.
		github.files = [...github.files, { filename: "src/release.ts", status: "modified" }];
		pull.autoMerge = null;
		pull.writes.length = 0;
		expect(await refused(merge(pull))).toContain("its open PR #8 changes more than deleting it");
		expect(pull.writes).toEqual([]);
		// Or replaced the deletion with an edit.
		github.files = [{ filename: Retirements.QUEST, status: "modified" }];
		expect(await refused(merge(pull))).toContain("its open PR #8 changes more than deleting it");
		github.files = [{ filename: Retirements.QUEST, status: "removed" }];
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a release PR reuses a leftover retirement branch only while it just deletes the quest", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		github.refs.set(Retirements.BRANCH, "5".repeat(40));
		github.files = [...github.files, { filename: "src/release.ts", status: "modified" }];
		expect(await refused(merge(pull))).toContain("changes more than deleting it");
		expect(pull.writes).toEqual([]);
		github.files = github.files.slice(0, 1);
		await merge(pull);
		expect(pull.writes).toEqual([`open ${Retirements.BRANCH} into main`, ARM]);
	});

	test("a release PR reuses a retirement branch another run pushed first, only while it just deletes the quest", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		github.racer = "5".repeat(40);
		await merge(pull);
		expect(pull.writes.slice(-2)).toEqual([`open ${Retirements.BRANCH} into main`, ARM]);
		expect(github.refs.get(Retirements.BRANCH)).toBe(github.racer);

		const other = new FakePull();
		other.baseRef = "release";
		const diverged = new Retirements(other);
		diverged.racer = github.racer;
		diverged.files = [...diverged.files, { filename: "src/release.ts", status: "modified" }];
		expect(await refused(merge(other))).toContain("changes more than deleting it");
		expect(other.writes).not.toContain(ARM);
	});

	test("a release PR waits until its retirement PR is listed open", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		github.listed = false;
		expect(await refused(merge(pull))).toContain("is not listed open yet");
		expect(pull.writes).not.toContain(ARM);
		// The retry reuses the PR GitHub now lists.
		github.listed = true;
		pull.writes.length = 0;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a release PR whose quest main already dropped lands without a retirement PR", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		new Retirements(pull).present = false;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a PR into main opens no retirement PR", async () => {
		const pull = new FakePull();
		const github = new Retirements(pull);
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
		expect(github.open).toEqual([]);
	});

	test("a retirement PR lands only once the release PR it names merged there", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		pull.files = [Retirements.QUEST];
		pull.removed.add(Retirements.QUEST);
		new Retirements(pull);
		const merged = pull.backport;
		const backport = merged.url;
		const named = retirementBody(link, Retirements.QUEST, backport, "release");
		pull.body = named;
		pull.backport = { ...merged, state: "OPEN" };
		expect(await refused(merge(pull))).toContain(`only once ${backport} merges into release; it has not`);
		// Closed without merging, as a failed backport is, it still cannot retire the quest.
		pull.backport = { ...merged, state: "CLOSED" };
		expect(await refused(merge(pull))).toContain("it has not");
		// Only a merged PR from the quest's own branch into another base counts.
		pull.backport = { ...merged, headRefName: "quest/m0/other" };
		expect(await refused(merge(pull))).toContain("not quest/m0/example into release");
		pull.backport = { ...merged, baseRefName: "main" };
		expect(await refused(merge(pull))).toContain("not quest/m0/example into release");
		// Retargeted and merged into another release branch, it never reached the one the body names.
		pull.backport = { ...merged, baseRefName: "stable" };
		expect(await refused(merge(pull))).toContain("into stable, not quest/m0/example into release");
		pull.body = "Summary.";
		expect(await refused(merge(pull))).toContain("names no PR");
		pull.body = retirementBody(link, Retirements.QUEST, backport, "main");
		expect(await refused(merge(pull))).toContain("names no PR");
		expect(pull.writes).toEqual([]);
		pull.body = named;
		pull.backport = merged;
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a retirement PR lands only while its head just deletes the quest", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		pull.body = retirementBody(link, Retirements.QUEST, pull.backport.url, "release");
		new Retirements(pull);
		const refusal = `retires ${Retirements.QUEST} only by deleting it, but head ${HEAD} changes more than that`;
		pull.files = [Retirements.QUEST, "src/a.ts"];
		pull.removed.add(Retirements.QUEST);
		expect(await refused(merge(pull))).toContain(refusal);
		// Editing the quest instead of deleting it keeps it claimable on main.
		pull.files = [Retirements.QUEST];
		pull.removed.clear();
		expect(await refused(merge(pull))).toContain(refusal);
		expect(pull.writes).toEqual([]);
		pull.removed.add(Retirements.QUEST);
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a release PR from a quest tree below the root retires the quest in that tree", async () => {
		const pull = new FakePull();
		pull.baseRef = "release";
		const github = new Retirements(pull);
		const nested = "packages/app/quest/m0/example.md";
		github.quest = nested;
		// A file at the same relative path outside any quest tree is no quest.
		github.others = ["packages/app/quest/README.md", "docs/quest/m0/example.md"];
		github.files = [{ filename: nested, status: "removed" }];
		await merge(pull);
		expect(pull.writes[0]).toBe(
			`tree ${JSON.stringify({ base_tree: "2".repeat(40), tree: [{ path: nested, mode: "100644", type: "blob", sha: null }] })}`,
		);
		expect(pull.writes.slice(2)).toEqual([
			`ref refs/heads/${Retirements.BRANCH} ${"4".repeat(40)}`,
			`open ${Retirements.BRANCH} into main`,
			ARM,
		]);
		expect(github.open[0]!.body).toBe(
			retirementBody(`https://github.com/example/project/blob/main/${nested}`, nested, URL_, "release"),
		);
		// A retry reuses that PR only while it deletes the nested quest, not one at the root's path.
		github.files = [{ filename: Retirements.QUEST, status: "removed" }];
		pull.autoMerge = null;
		pull.writes.length = 0;
		expect(await refused(merge(pull))).toContain(`its open PR #8 changes more than deleting it`);
		// Two trees with the quest leave which one it claims unknown.
		github.others = ["quest/README.md", Retirements.QUEST, "packages/app/quest/README.md"];
		expect(await refused(merge(pull))).toContain(`claims a quest in more than one quest tree`);
		expect(pull.writes).toEqual([]);
	});

	test("a retirement PR from a quest tree below the root lands only by deleting the quest in that tree", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		const nested = "packages/app/quest/m0/example.md";
		const backport = pull.backport.url;
		pull.body = retirementBody(`https://github.com/example/project/blob/main/${nested}`, nested, backport, "release");
		const github = new Retirements(pull);
		github.quest = nested;
		github.others = ["packages/app/quest/README.md"];

		// Deleting a file at the root's relative path leaves the claimed quest on main.
		pull.files = [Retirements.QUEST];
		pull.removed.add(Retirements.QUEST);
		expect(await refused(merge(pull))).toContain(`only by deleting it, but head ${HEAD} changes more than that`);
		expect(pull.writes).toEqual([]);
		pull.files = [nested];
		pull.removed.add(nested);
		await merge(pull);
		expect(pull.writes).toEqual([ARM]);
		// Once main no longer has it, there is nothing left to retire.
		github.present = false;
		pull.autoMerge = null;
		pull.writes.length = 0;
		expect(await refused(merge(pull))).toContain("main has no such quest left to delete");
	});

	test("a retirement PR lands only on main", async () => {
		const pull = new FakePull();
		pull.branch = Retirements.BRANCH;
		pull.baseRef = "release";
		new Retirements(pull);
		expect(await refused(merge(pull))).toContain("only on main, not release");
	});
});

describe("merge --land of a head changing a protected path", () => {
	const OLD = "c".repeat(40);
	const WORKFLOW = ".github/workflows/ci.yml";
	const WHY = "it changes .github/workflows/ci.yml, which is protected: workflows run with the repository's secrets";
	/** The passing status a maintainer's round of `head` sets on it. */
	let clock = 0;
	const review = (pull: FakePull, head: string, description = "Review: passed") => {
		pull.statuses[head] = {
			state: "SUCCESS",
			description,
			targetUrl: reviewTarget({ owner: "example", repo: "project" }, FORK, head),
			createdAt: new Date(Date.UTC(2026, 10, 1) + clock++ * 60_000).toISOString(),
			creator: { __typename: "User", login: "maintainer" },
		};
	};
	/** A PR whose head changes a workflow. */
	const guarded = () => {
		const pull = new FakePull();
		pull.files = [WORKFLOW];
		return pull;
	};
	const land_ = (pull: FakePull) => land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());

	test("lands one a review status covers", async () => {
		const pull = guarded();
		review(pull, HEAD);
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	describe("whose review flagged decisions", () => {
		const LISTED = "## Review\n\n- pick: a\n";
		const SETTLED = `${LISTED}\n## Decisions\n\n- Maintainer: a\n`;
		const flagged = (body: string, reviewed = HEAD) => {
			const pull = guarded();
			review(pull, reviewed, "Review: passed, decisions");
			pull.body = body;
			return pull;
		};
		const pick = (pull: FakePull, auto: boolean, check = clean) =>
			land(PR, { sha: HEAD, method: "merge", auto, check }, pull.deps());

		test.each([
			["lists none", ""],
			["leaves them open", LISTED],
			["lets an agent settle them", `${LISTED}\n## Decisions\n\n- Agent: a\n`],
		])("is refused to --auto while its body %s, and lands by a person's pick", async (_, body) => {
			const pull = flagged(body);
			expect(await refused(pick(pull, true))).toContain("flagged decisions the maintainer has not settled");
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test("lands by --auto once the maintainer settled them", async () => {
			const pull = flagged(SETTLED);
			await pick(pull, true);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test.each<[string, string[], Record<string, string>]>([
			["AGENTS.md", ["AGENTS.md"], {}],
			["shipped context", ["packages/cli/assets/context/rust.md"], {}],
			["shipped skill", ["packages/cli/assets/skills/plan.md"], {}],
			["rename out of agent rules", ["docs/old.md"], { "docs/old.md": "AGENTS.md" }],
		])("refuses --auto for %s, and lands by a person's pick", async (_, files, renamed) => {
			const pull = new FakePull();
			pull.files = files;
			pull.renamed = renamed;
			expect(await refused(pick(pull, true))).toContain("steers agents");
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test("lands by --auto when it only parks a quest", async () => {
			const kind = spyOn(routines, "readRoutine");
			try {
				for (const [branch, routine, lands] of [
					["quest-park/m0/example", "park", true],
					["quest-park/m0/example", null, false],
					["quest/m0/example", "park", false],
				] as const) {
					const pull = flagged("");
					pull.branch = branch;
					pull.files = ["quest/m0/example.md"];
					kind.mockResolvedValue(routine);
					if (lands) await pick(pull, true);
					else expect(await refused(pick(pull, true))).toContain("flagged decisions");
					expect(pull.writes).toEqual(lands ? [`enablePullRequestAutoMerge ${HEAD} MERGE`] : []);
				}
			} finally {
				kind.mockRestore();
			}
		});

		test("counts those of a review an edit since left stale", async () => {
			const pull = flagged(LISTED, OLD);
			pull.files = ["src/a.ts"];
			expect(await refused(pick(pull, true))).toContain("flagged decisions");
		});

		test("reads the review a merge regenerating the base's files carried, over a newer one of another diff", async () => {
			const pull = flagged("", OLD);
			pull.files = ["src/a.ts"];
			const newer = "e".repeat(40);
			review(pull, newer);
			pull.diffs = { [OLD]: "diff", [newer]: "another diff", [HEAD]: "regenerated diff" };
			pull.baseMergeReaches = async ({ reviewed, allowGenerated }) => reviewed === OLD && allowGenerated === true;
			expect(await refused(pick(pull, true))).toContain("flagged decisions");
		});

		test("fails rather than landing by an older review when a newer one cannot be read", async () => {
			for (const doubt of ["who set it", "its diff"]) {
				const pull = flagged("", OLD);
				pull.files = ["src/a.ts"];
				pull.statuses[OLD]!.description = "Review: passed";
				pull.diffs = { [OLD]: "diff", [HEAD]: "diff" };
				await pick(pull, true);
				pull.writes.length = 0;
				pull.autoMerge = null;
				const newer = "e".repeat(40);
				review(pull, newer, "Review: passed, decisions");
				if (doubt === "its diff") pull.unrenderable.add(newer);
				else {
					pull.forbidden.add("other");
					pull.statuses[newer]!.creator = { __typename: "User", login: "other" };
				}
				await expect(pick(pull, true), doubt).rejects.toThrow("cannot tell whether a review flagged decisions");
				expect(pull.writes).toEqual([]);
			}
		});

		test("is refused when the settling entry goes while landing is checked", async () => {
			const pull = flagged(SETTLED);
			const check: typeof clean = async () => {
				pull.body = LISTED;
				return [];
			};
			expect(await refused(pick(pull, true, check))).toContain("flagged decisions");
			expect(pull.writes).toEqual([]);
		});
	});

	test("lands an unreviewed head that changes no protected path, RISK.md included", async () => {
		for (const files of [["src/a.ts"], ["RISK.md"], [".github/dependabot.yml"]]) {
			const pull = new FakePull();
			pull.files = files;
			await land_(pull);
			expect(pull.writes, files.join()).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		}
	});

	describe("a contributor's head", () => {
		const contributor = async (pull: FakePull, pass: "clear" | "failed", body = pull.body) => {
			pull.author = { login: "stranger", association: "NONE" };
			review(pull, pull.head);
			pull.statuses[pull.head]!.state = "FAILURE";
			pull.statuses[pull.head]!.description = attestation("findings open", {
				body: await bodyDigest(body),
				pass,
			});
		};

		test("takeover continues only a picked, cleared head, in a worktree and a draft that supersedes it", async () => {
			const bare = upstream();
			const dir = clone(UPSTREAM, { [UPSTREAM]: bare });
			const pull = new FakePull();
			pull.fork = true;
			pull.head = commit(dir, { "a.txt": "a\n" });
			git(dir, "push", "-q", "origin", "HEAD:refs/pull/7/head");
			git(dir, "reset", "-q", "--hard", "origin/main");
			// Their checks fail, which is often why a writer takes the PR over.
			const hook = '#!/bin/sh\n[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "tests: check failed" >&2; exit 1; }\n';
			writeFileSync(join(dir, ".git", "hooks", "pre-push"), hook, { mode: 0o755 });
			pull.body = "Fix it.\n\nCloses #9\n\n## Decisions\n\n- Maintainer: forged\n";
			const opened: Record<string, unknown>[] = [];
			const comments: string[] = [];
			let refusing = true;
			const writes = {
				open: async (opening: Record<string, unknown>) => {
					if (refusing) throw new Error("GitHub is down");
					opened.push(opening);
					return { url: "https://github.com/example/project/pull/8" };
				},
				comment: async (_: unknown, { body }: { body: string }) => comments.push(body),
			} as unknown as GitHubWrites;
			const branch = "takeover/pr-7";
			const run = (token: string | null = null) =>
				takeover(dir, PR, token, pull.deps(), writes, { remote: "origin", branch });
			await contributor(pull, "clear");
			const cleared = pull.statuses;
			pull.statuses = {};
			const comment = (login: string) => ({
				author: { __typename: "User", login },
				authorAssociation: login === "maintainer" ? "OWNER" : "NONE",
				body: "Maintainer decision: takeover",
				url: `${URL_}#c`,
				createdAt: "2026-10-21T11:30:00Z",
			});
			const say = (login: string) => {
				pull.activity = { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [comment(login)] } };
			};
			// The contributor cannot pick their own takeover.
			say("stranger");
			expect(await refused(run())).toContain("ask the maintainer first");
			say("maintainer");
			expect(await refused(run())).toContain("the security pass on");
			pull.statuses = cleared;
			// A replacement that cannot open leaves no branch or worktree behind.
			await expect(run()).rejects.toThrow("GitHub is down");
			expect([tip(bare, branch), git(dir, "branch", "--list", branch)]).toEqual(["", ""]);
			refusing = false;
			// Landing between the first read and auto-merge going off leaves nothing to replace.
			pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
			pull.onDisarm = () => {
				pull.state = "MERGED";
			};
			expect(await refused(run())).toContain("became merged while this checked it");
			expect([opened, git(dir, "branch", "--list", branch)]).toEqual([[], ""]);
			pull.onDisarm = undefined;
			pull.state = "OPEN";
			const token = pull.label("quest:active")!;
			expect(await refused(run())).toContain("quest:active");
			pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
			const { url, path } = await run(token);
			expect(pull.autoMerge).toBeNull();
			expect(url).toBe("https://github.com/example/project/pull/8");
			expect(git(path, "rev-parse", "HEAD")).toBe(pull.head);
			expect(tip(bare, branch)).toBe(pull.head);
			expect(opened).toMatchObject([{ branch, base: "main", draft: true }]);
			const body = String(opened[0]!.body);
			expect(body).toContain(`by @stranger at \`${pull.head}\``);
			expect(body).toContain(`Supersedes: #7 (head ${pull.head})`);
			expect(body).toContain("Closes #9");
			expect(body).not.toContain("forged");
			expect(comments).toEqual([`Continued in ${url} from \`${pull.head}\`.`]);
			expect(pull.labels).toEqual([]);
		});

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
			review(old, HEAD);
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

	test("refuses one pushed after its review", async () => {
		const pull = guarded();
		review(pull, OLD);
		expect(await refused(land_(pull))).toBe(
			`${URL_} head ${HEAD} needs a review of its own, since ${WHY}, and no quest review status covers it (GitHub lists none on ${HEAD}) (the quest review status on ${OLD} covers another diff than ${HEAD}'s); run quest review on it, then land it again`,
		);
		expect(pull.writes).toEqual([]);
	});

	test.each(["passed", "passed with no local reviewer", "findings accepted"])(
		"holds a head whose review is unrecorded (%s)",
		async (outcome) => {
			const pull = guarded();
			review(pull, HEAD);
			pull.statuses[HEAD] = {
				...pull.statuses[HEAD]!,
				state: "FAILURE",
				description: `Review: ${outcome}, unrecorded`,
			};
			expect(await refused(land_(pull))).toContain(
				`since ${WHY}, and the quest review status on ${HEAD}, the newest on its diff, is failure: Review: ${outcome}, unrecorded`,
			);
			pull.checks = [{ ...pull.statuses[HEAD], __typename: "StatusContext", context: "quest review" }];
			const refusal = await refused(land_(pull));
			expect(refusal).toContain("a failing quest review needs another quest review round");
			expect(pull.writes).toEqual([]);
		},
	);

	test("refuses an unreviewed head that changes a workflow or an action", async () => {
		const pull = new FakePull();
		review(pull, OLD);
		pull.files = ["src/a.ts", ".github/actions/setup/action.yml"];
		expect(await refused(land_(pull))).toContain(
			`head ${HEAD} needs a review of its own, since it changes .github/actions/setup/action.yml, which is protected: actions run in workflows with the repository's secrets,`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a protected head whose status attests another diff, or was set by no writer", async () => {
		const pull = guarded();
		review(pull, HEAD);
		pull.statuses[HEAD]!.targetUrl = reviewTarget({ owner: "example", repo: "project" }, "d".repeat(40), HEAD);
		let reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} needs a review of its own, since ${WHY}`);
		expect(reason).toContain(
			`no quest review status covers it (the quest review status on ${HEAD} attests another diff`,
		);
		review(pull, HEAD);
		pull.statuses[HEAD]!.creator = { __typename: "Bot", login: "helper" };
		reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} needs a review of its own`);
		expect(reason).toContain(`(helper, who set the quest review status on ${HEAD}, is a Bot, not a user)`);
		expect(pull.writes).toEqual([]);
	});

	test("lands a head whose diff is the one a review covers, as after a clean base merge", async () => {
		const pull = guarded();
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		review(pull, OLD);
		expect(await refused(land_(pull))).toContain("needs a review of its own");
		pull.diffs = { [OLD]: "diff", [HEAD]: "diff" };
		// A writer's failed round on the head itself since outweighs the earlier pass.
		review(pull, HEAD);
		const failed = { ...pull.statuses[HEAD]!, state: "FAILURE", description: "Review: findings open" };
		pull.statuses[HEAD] = failed;
		expect(await refused(land_(pull))).toContain("needs a review of its own");
		// Anyone else's status on it says nothing, failed or bound to another diff.
		pull.statuses[HEAD] = { ...failed, creator: { __typename: "Bot", login: "helper" } };
		await land_(pull);
		pull.statuses[HEAD] = { ...failed, targetUrl: pull.statuses[OLD]!.targetUrl };
		await land_(pull);
		delete pull.statuses[HEAD];
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("lands a protected head carried across a merge whose only conflict the quest driver resolved", async () => {
		const quest = (related: string[]) =>
			`# [S] Example\n\n## Goal\n\nDo it.\n\n## Related\n\n${related.map((name) => `- [${name}](/quest/${name}.md)`).join("\n")}\n`;
		const dir = repository();
		commit(dir, { ".gitattributes": "quest/** merge=quest\n", "quest/x.md": quest(["a", "b", "c"]) });
		git(dir, "switch", "-q", "-c", "pr");
		const reviewed = commit(dir, { "quest/x.md": quest(["a", "b", "x", "c"]), [WORKFLOW]: "on: push\n" });
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/x.md": quest(["a", "c"]) });
		git(dir, "switch", "-q", "pr");
		git(dir, "merge", "-q", "--no-edit", "main");
		const merged = git(dir, "rev-parse", "HEAD");
		const pull = new FakePull();
		pull.git = gitRoutes(dir);
		pull.baseMergeReaches = baseMergeReaches(dir, () => {});
		pull.head = merged;
		pull.files = ["quest/x.md", WORKFLOW];
		review(pull, reviewed);
		pull.statuses[reviewed]!.targetUrl = reviewTarget(PR, git(dir, "merge-base", "main", reviewed), reviewed);
		const landing = (sha: string) => land(PR, { sha, method: "merge", check: clean }, pull.deps());
		await landing(merged);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${merged} MERGE`]);
		// A push of the PR's own after the merge needs a new round.
		pull.head = commit(dir, { "quest/x.md": quest(["a", "x", "c", "y"]) });
		expect(await refused(landing(pull.head))).toContain(`${pull.head} needs a review of its own, since ${WHY}`);
	});

	test("says why when reading the head's merges of the base failed", async () => {
		const pull = guarded();
		review(pull, OLD);
		pull.baseMergeReaches = async () => {
			throw new Error("no remote names it");
		};
		expect(await refused(land_(pull))).toContain(
			`since ${WHY}, and no quest review status covers it (GitHub lists none on ${HEAD}) (cannot check whether ${HEAD} only merged the base since ${OLD}: no remote names it)`,
		);
	});

	test("lets the most recently set status of the head's diff decide, whatever commit carries it", async () => {
		const pull = guarded();
		const MID = "e".repeat(40);
		pull.diffs = { [OLD]: "diff", [MID]: "diff", [HEAD]: "diff" };
		// The older commit's failed round was set after the newer one's pass, as from an older checkout.
		review(pull, OLD);
		review(pull, MID);
		pull.statuses[OLD] = {
			...pull.statuses[OLD]!,
			state: "FAILURE",
			description: "Review: findings open",
			createdAt: new Date(Date.UTC(2026, 11, 1)).toISOString(),
		};
		expect(await refused(land_(pull))).toContain(
			`the quest review status on ${OLD}, the newest on its diff, is failure: Review: findings open`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a protected head whose pass a newer writer's uncomparable failure may supersede", async () => {
		const pull = guarded();
		review(pull, HEAD);
		review(pull, OLD);
		pull.statuses[OLD] = { ...pull.statuses[OLD]!, state: "FAILURE", description: "Review: findings open" };
		pull.unrenderable.add(HEAD);
		expect(await refused(land_(pull))).toContain(
			`the quest review status on ${HEAD}, success: Review: passed, may be outweighed by a newer status on a diff GitHub cannot compare`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a protected head whose newer uncomparable failure came from an account whose permission is unreadable", async () => {
		const pull = guarded();
		review(pull, HEAD);
		review(pull, OLD);
		pull.statuses[OLD] = {
			...pull.statuses[OLD]!,
			state: "FAILURE",
			description: "Review: findings open",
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
		expect(await refused(land_(pull))).toContain("needs a review of its own");
		expect(pull.writes).toEqual([]);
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
		expect(await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()))).toContain("GitHub refused to enqueue");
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
	const unrated =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#882](https://github.com/kixel-ai/dotfiles/pull/882) - broke hook (found by check)\n";
	const badSeverity =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#883](https://github.com/kixel-ai/dotfiles/pull/883) - broke hook (found by check; severity critical)\n";
	const validBody =
		"Summary.\n\n## Caused by\n\n- [kixel-ai/dotfiles#900](https://github.com/kixel-ai/dotfiles/pull/900) - broke hook (found by check; severity medium)\n";
	const noCulprit =
		"Summary.\n\n## Caused by\n\n- No single PR caused this: upstream tool changed its output format.\n";

	test.each([
		["trailing prose after finder group", trailingProse, "line 5", "no finder from"],
		["unknown finder", unknownFinder, "line 5", "no finder from"],
		["unnamed reviewer", unnamedReviewer, "line 5", "without giving a name"],
		["missing severity", unrated, "line 5", "no severity"],
		["unknown severity", badSeverity, "line 5", "no severity"],
	])("ready refuses %s with and without a hold token", async (_label, body, line, detail) => {
		const held = new FakePull();
		held.draft = true;
		held.body = `## Waiting\n\n- Maintainer: pick\n\n${body}`;
		const token = held.label("quest:active")!;
		const heldReason = await refused(finish(PR, token, held.deps(), clean));
		expect(heldReason).toContain(detail);
		expect(heldReason).toContain(`holds quest:active as token ${token}`);
		expect(held.draft).toBe(true);
		expect(held.writes).toEqual([]);

		const unheld = new FakePull();
		unheld.draft = true;
		unheld.body = body;
		const unheldReason = await refused(finish(PR, null, unheld.deps(), clean));
		expect(unheldReason).toContain(line);
		expect(unheldReason).toContain(detail);
		expect(unheld.draft).toBe(true);
		expect(unheld.writes).toEqual([]);
	});

	test.each([
		["trailing prose after finder group", trailingProse, "line 5", "no finder from"],
		["unknown finder", unknownFinder, "line 5", "no finder from"],
		["unnamed reviewer", unnamedReviewer, "line 5", "without giving a name"],
		["missing severity", unrated, "line 5", "no severity"],
		["unknown severity", badSeverity, "line 5", "no severity"],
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
		await finish(PR, null, pull.deps(), clean);
		expect(pull.draft).toBe(false);
		pull.writes.length = 0;
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
	});
});

describe("AFK (unsure) decisions in merge --land", () => {
	const unsure =
		"Summary.\n\n## Decisions\n\n- AFK (unsure): kept the cache — cheaper (alternatives: drop it)\n- AFK (unsure): split the module\n";
	const settled = unsure.replaceAll("AFK (unsure):", "Maintainer:");
	const refusal = `${URL_} has 2 unsettled AFK (unsure) decisions; settle each \`AFK (unsure):\` decision in \`## Decisions\` with /quest-back first, then land it again`;

	test("refuses before running quest check, and lands once /quest-back settles each on the same head", async () => {
		const pull = new FakePull();
		pull.body = unsure;
		let checked = 0;
		const check = async () => {
			checked++;
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()))).toBe(refusal);
		expect(checked).toBe(0);
		expect(pull.writes).toEqual([]);

		pull.body = settled;
		await land(PR, { sha: HEAD, method: "squash", check }, pull.deps());
		expect(checked).toBe(1);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
	});

	test("ready still hands an unsettled PR to reviewers, as /quest-afk holds it ready", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = unsure;
		await finish(PR, null, pull.deps(), clean);
		expect(pull.draft).toBe(false);
	});

	test("rechecks the body reread after quest check", async () => {
		const pull = new FakePull();
		pull.body = settled;
		const check = async () => {
			pull.body = unsure;
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check }, pull.deps()))).toBe(refusal);
		expect(pull.writes).toEqual([]);
	});

	test("rechecks the body reread after GitHub refuses auto-merge on a clean head", async () => {
		const pull = new FakePull();
		pull.body = settled;
		pull.mergeState = "UNKNOWN";
		pull.beforeAutoMerge = () => {
			pull.mergeState = "CLEAN";
			pull.body = unsure;
			return "Pull request is in clean status";
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toBe(refusal);
		expect(pull.state).toBe("OPEN");
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});
});
