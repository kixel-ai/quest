// What the hold tests share: an in-memory PR on GitHub, with the landing check mocked.

import { expect, mock } from "bun:test";
import { Refusal } from "@kixel-ai/quest-core/forge";
import type { BaseMergeReaches, GitHubDependencies, ObjectValue } from "@kixel-ai/quest-github/client";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import * as landedModule from "../src/pr/landed";

export const realCheck = landedModule.landingCheck;
// `quest pr land` and `quest pr ready` through main would fetch the PR from GitHub to check it; these PRs exist only in memory.
mock.module("../src/pr/landed", () => ({
	...landedModule,
	landingCheck: () => async () => [],
}));

export const PR = { owner: "example", repo: "project", number: 7 };
export const URL_ = "https://github.com/example/project/pull/7";
export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
const MERGE_GROUP = "d".repeat(40);
/** The head's merge base with the base. */
export const FORK = "f".repeat(40);
/** A landing check that finds nothing. */
export const clean = async () => [];

interface Event {
	__typename: "LabeledEvent" | "AutoMergeEnabledEvent" | "AddedToMergeQueueEvent";
	id: string;
	createdAt: string;
	label?: { name: string };
	actor?: { login: string };
}

/** The maintainer's `quest review` status on `sha`: a pass whose description ends in `rest`. */
export const reviewed = (sha: string, rest = ", asks none"): ObjectValue => ({
	id: `SC_${sha.slice(0, 8)}`,
	state: "SUCCESS",
	description: `Review: passed${rest}`,
	targetUrl: `https://github.com/example/project/compare/${FORK}...${sha}`,
	createdAt: "2026-10-21T11:30:00Z",
	creator: { __typename: "User", login: "maintainer" },
});

/** One PR on GitHub: its labels, timeline, and landing state. */
export class FakePull {
	state = "OPEN";
	draft = false;
	title = "fix: it";
	body = "Summary.";
	/** The claimed quest on the default branch. */
	questText = "# [S] Example\n\n## Goal\n\nShip.\n";
	/** The base branch's `quest.toml`, or null when the repository has none. */
	manifestText: string | null = null;
	/** The base branch's `.github/workflows` files, by file name. */
	workflows: Record<string, string> = {};
	/** Workflow file names present on the PR head's tree; defaults to `Object.keys(this.workflows)`. */
	headWorkflowNames?: string[];
	/** Workflow paths marked disabled in GitHub Actions settings (e.g. `.github/workflows/slow.yml`). */
	disabledWorkflows = new Set<string>();
	/** Simulate an incomplete `/actions/workflows` response (`{"total_count":N,"workflows":[]}`). */
	incompleteWorkflows = false;
	/** The base branch's release-plz config, by file name, when it has one. */
	releasePlz: string | null = null;
	/** The PR's author as GitHub's REST API shows it. */
	author: { login: string; association: string; type?: "User" | "Bot" } = { login: "maintainer", association: "OWNER" };
	authorDeleted = false;
	fork = false;
	/** The head's fork was deleted; GitHub then shows no head repository. */
	headDeleted = false;
	/** The repository that owns the PR's head, as the landing node reports it. */
	headRepository = "example/project";
	private get reportedHeadRepository(): string {
		return this.fork && this.headRepository === "example/project" ? "stranger/project" : this.headRepository;
	}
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
	/** Runs on each comparison of the head with the base, whose last is the last request before landing. */
	afterCompare?: () => void;
	base = BASE;
	/** Where the head forked from the base, as each comparison reports it. */
	mergeBase = FORK;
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
	permissions = new Map([
		["maintainer", "write"],
		["writer", "write"],
	]);
	/**
	 * The `quest review` status on each commit, as GraphQL's `StatusContext` gives it. Unless it is `unreviewed`, a PR
	 * without any has a passing one on its head, which trips no `Ask first` gate.
	 */
	statuses: Record<string, ObjectValue> = {};
	unreviewed = false;
	/** The bot the token belongs to, if not a person. */
	bot?: string;
	private get reviews(): Record<string, ObjectValue> {
		if (this.unreviewed || Object.keys(this.statuses).length > 0) return this.statuses;
		return { [this.head]: reviewed(this.head) };
	}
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
			viewer: async () => this.bot ?? (this.viewerDidAuthor ? this.author.login : "writer"),
			viewerAccess: async () =>
				!this.viewerCanLabel ? "read" : this.permissions.get(this.author.login) === "write" ? "write" : "triage",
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
				permissions: { push: false },
				...(this.allowAutoMerge === null ? {} : { allow_auto_merge: this.allowAutoMerge }),
				...this.methods,
			});
		if (url.pathname === "/repos/example/project/pulls/7" && method === "PATCH") {
			try {
				this.before[body.state === "closed" ? "closePullRequest" : "updatePullRequest"]?.();
			} catch (error) {
				return json(403, { message: (error as Error).message });
			}
			if (typeof body.body === "string") this.edit(body.body);
			if (typeof body.state === "string") this.state = body.state.toUpperCase();
			if (typeof body.title === "string") this.writes.push("edit title");
			if (typeof body.body === "string") this.writes.push("edit body");
			if (body.state === "closed") this.writes.push("closePullRequest");
			return json(200, {
				number: 7,
				title: this.title,
				body: this.body,
				state: this.state.toLowerCase(),
			});
		}
		if (url.pathname === "/repos/example/project/labels" && method === "POST") {
			try {
				this.before.createLabel?.();
			} catch (error) {
				return json(403, { message: (error as Error).message });
			}
			const name = String(body.name);
			if (
				(name === "quest:active" && this.labelId !== null) ||
				(name === "quest:awaiting-pick" && this.pickLabelId !== null)
			)
				return json(422, { message: "Validation Failed" });
			if (name === "quest:active") this.labelId = "created";
			if (name === "quest:awaiting-pick") this.pickLabelId = "P";
			return json(201, { id: name === "quest:active" ? "created" : "P", name });
		}
		const labelPath = /^\/repos\/example\/project\/labels\/([^/]+)$/.exec(url.pathname);
		if (labelPath && method === "GET") {
			const name = decodeURIComponent(labelPath[1]!);
			const id = name === "quest:active" ? this.labelId : name === "quest:awaiting-pick" ? this.pickLabelId : null;
			return id === null ? json(404, { message: "Not Found" }) : json(200, { id, name });
		}
		if (url.pathname === "/repos/example/project/issues/7/labels" && method === "POST") {
			try {
				this.before.addLabelsToLabelable?.();
			} catch (error) {
				return json(403, { message: (error as Error).message });
			}
			if (!this.viewerCanLabel) return json(403, { message: "Must have triage access" });
			for (const name of (body.labels as string[] | undefined) ?? []) this.label(name);
			const names = ((body.labels as string[] | undefined) ?? []).join(", ");
			for (const name of (body.labels as string[] | undefined) ?? []) this.writes.push(`add ${name}`);
			return json(200, { labels: names ? names.split(", ").map((name) => ({ name })) : [] });
		}
		const removeLabel = /^\/repos\/example\/project\/issues\/7\/labels\/([^/]+)$/.exec(url.pathname);
		if (removeLabel && method === "DELETE") {
			try {
				this.before.removeLabelsFromLabelable?.();
			} catch (error) {
				return json(403, { message: (error as Error).message });
			}
			if (!this.viewerCanLabel) return json(403, { message: "Must have triage access" });
			const name = decodeURIComponent(removeLabel[1]!);
			if (!this.labels.includes(name)) return json(404, { message: "Not Found" });
			this.labels = this.labels.filter((each) => each !== name);
			this.writes.push(`remove ${name}`);
			if (this.dropLabelReply) {
				this.dropLabelReply = false;
				throw new TypeError("connection dropped after label removal");
			}
			return new Response(null, { status: 204 });
		}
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
			if (query.includes("query BaseWorkflows(")) {
				const entries = Object.entries(this.workflows).map(([name, text]) => ({
					name,
					type: "blob",
					object: { text, isTruncated: false },
				}));
				return json(200, { data: { repository: { object: entries.length === 0 ? null : { entries } } } });
			}
			if (query.includes("query WorkflowPaths(")) {
				const names = this.headWorkflowNames ?? Object.keys(this.workflows);
				const entries = names.map((name) => ({ name, type: "blob" }));
				return json(200, { data: { repository: { object: entries.length === 0 ? null : { entries } } } });
			}
			if (query.includes("query FileTexts(")) {
				const vars = (body.variables ?? {}) as Record<string, string>;
				const repository: Record<string, { text: string; isTruncated: false } | null> = {};
				for (const [key, value] of Object.entries(vars)) {
					if (!/^f\d+$/.test(key)) continue;
					const path = value.slice(value.indexOf(":") + 1);
					const text =
						path === "quest.toml"
							? this.manifestText
							: path.endsWith("release-plz.toml")
								? path === this.releasePlz
									? ""
									: null
								: this.questText;
					repository[key] = text === null ? null : { text, isTruncated: false };
				}
				return json(200, { data: { repository } });
			}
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
			return collaboratorPermission(this.forbidden.has(login) ? 403 : this.permissions.get(login));
		}
		if (url.pathname === "/user" && method === "GET") return json(200, { login: "maintainer" });
		if (/^\/repos\/example\/project\/branches\/[\w-]+$/.test(url.pathname)) return json(200, { protection: {} });
		if (url.pathname === "/repos/example/project/activity") return json(200, this.pushes);
		if (url.pathname === "/repos/example/project/actions/runs" && url.searchParams.get("head_sha") === this.head)
			return json(200, { total_count: this.runs.length, workflow_runs: this.runs });
		if (url.pathname === "/repos/example/project/actions/workflows") {
			const workflows = this.incompleteWorkflows
				? []
				: Object.keys(this.workflows).map((name, index) => {
						const path = `.github/workflows/${name}`;
						return {
							id: index + 1,
							name,
							path,
							state: this.disabledWorkflows.has(path) ? "disabled_manually" : "active",
						};
					});
			return json(200, { total_count: Object.keys(this.workflows).length, workflows });
		}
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
			// Those that ask for one commit: a review status's, and `quest pr land`'s own check of the head.
			if (compared[1] === this.head && url.search === "?per_page=1") {
				this.afterCompare?.();
			}
			return json(200, {
				status: compared[1] === this.head ? this.comparison : "ahead",
				base_commit: { sha: this.base },
				merge_base_commit: { sha: this.mergeBase },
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
				title: this.title,
				body: this.body,
				user: this.authorDeleted
					? null
					: { login: this.author.login, type: this.author.login.endsWith("[bot]") ? "Bot" : "User" },
				author_association: this.author.association,
				base: { ref: this.baseRef, repo: { id: 1, full_name: "example/project", default_branch: "main" } },
				head: { ref: this.branch, sha: this.head, repo: this.headDeleted ? null : { id: this.fork ? 2 : 1 } },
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
				this.autoMerge ??= {
					enabledAt: "2026-10-21T12:00:00Z",
					mergeMethod: method,
					commitBody: variables.body ?? null,
				};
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
		if (query.includes("userContentEdits"))
			return {
				data: {
					repository: {
						pullRequest: {
							body: this.body,
							userContentEdits: {
								pageInfo: { hasNextPage: false },
								nodes: this.edits.map((diff, index) => ({
									id: String(this.edits.length - index),
									diff,
									deletedAt: null,
								})),
							},
						},
					},
				},
			};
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
								nodes: Object.entries(this.reviews).map(([oid, context]) => ({
									commit: { oid, status: { context } },
								})),
							},
						},
					},
				},
			};
		if (query.includes("query ReviewStatus")) {
			const status = this.reviews[String(variables.sha)];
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
							comments: {
								...empty,
								nodes: this.comments.map(({ id, body, user, author_association, created_at }) => ({
									url: `${URL_}#issuecomment-${id}`,
									body,
									author: { __typename: "User", ...(user as ObjectValue) },
									authorAssociation: author_association,
									createdAt: created_at,
								})),
							},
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
						author: { __typename: this.author.type ?? "User", login: this.author.login },
						baseRepository: { databaseId: 123 },
						claim: { nodes: [{ commit: { oid: this.claim } }] },
						url: URL_,
						state: this.state,
						isDraft: this.draft,
						title: this.title,
						body: this.body,
						isCrossRepository: this.fork,
						headRepository: { nameWithOwner: this.reportedHeadRepository },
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
			repository: { nameWithOwner: "example/project" },
			headRefOid: this.head,
			headRefName: this.branch,
			headRepository: { nameWithOwner: this.reportedHeadRepository },
			merged: this.state === "MERGED",
			autoMergeRequest: this.autoMerge,
			mergeQueueEntry: this.queueEntry,
			isMergeQueueEnabled: this.queue,
		};
	}

	entry(): ObjectValue {
		return { state: "QUEUED", headCommit: { oid: MERGE_GROUP }, pullRequest: { headRefOid: this.head } };
	}
}

/** The refusal a promise rejects with. */
export async function refused(work: Promise<unknown>): Promise<string> {
	const error = await work.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(Refusal);
	return (error as Refusal).message;
}
