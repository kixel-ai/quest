// A fake GitHub for `quest pr status`: recorded GraphQL answers and the REST reads around them.
import { expect } from "bun:test";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import type { GitHubReadDependencies } from "../src/client";
import { reviewTarget } from "../src/review-trust";

export const A = "a".repeat(40);
export const B = "b".repeat(40);
/** The risk file an older quest's review status names. */
export const RISK_ID = "d".repeat(12);
/** Where every head branched from `main`. */
export const MERGE_BASE = "e".repeat(40);
export const pr = { owner: "example", repo: "project", number: 1 };
export const URL_ = "https://github.com/example/project/pull/1";

export type Node = Record<string, unknown>;
export const page = (nodes: Node[], next?: string) => ({
	pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
	nodes,
});

/** A recorded GraphQL response; omitted connections stand for ones the query skipped. */
export const CI = ".github/workflows/ci.yml";

export function pull(
	fields: {
		head?: string;
		checks?: ReturnType<typeof page> | null;
		reviews?: ReturnType<typeof page>;
		threads?: ReturnType<typeof page>;
		reactions?: Node[];
	} & Node = {},
) {
	const { head = A, checks, reviews, threads, reactions = [], ...rest } = fields;
	// The status query reads the exits and the comments of the timeline apart.
	const { timelineItems: suppliedTimeline, ...extra } = rest;
	const timeline = {
		pageInfo: { hasPreviousPage: false, startCursor: null },
		nodes: [],
		...(suppliedTimeline as Node | undefined),
	} as Node & { nodes: Node[] };
	const { nodes: events } = timeline;
	const holdTimeline = {
		pageInfo: timeline.pageInfo,
		nodes: events.filter((event) => event.__typename === "LabeledEvent"),
	};
	const comment = (event: Node) => event.__typename === "IssueComment";
	return {
		data: {
			repository: {
				pullRequest: {
					id: "PR_1",
					url: URL_,
					body: "Summary.",
					author: { __typename: "User", login: "maintainer" },
					authorAssociation: "OWNER",
					createdAt: "2026-10-07T11:00:00Z",
					updatedAt: "2026-10-07T12:00:00Z",
					work: { nodes: [] },
					baseRefName: "main",
					baseRefOid: "b".repeat(40),
					number: 1,
					baseRepository: { id: "R_base", databaseId: 1 },
					claim: { nodes: [] },
					headRepository: { id: "R_base", nameWithOwner: "example/project" },
					headRefName: "quest/m0/example",
					isMergeQueueEnabled: false,
					labels: { nodes: [] },
					title: "fix: it",
					state: "OPEN",
					isDraft: false,
					headRefOid: head,
					mergeable: "MERGEABLE",
					mergeStateStatus: "BLOCKED",
					reviewDecision: "REVIEW_REQUIRED",
					autoMergeRequest: null,
					mergeQueueEntry: null,
					timelineItems: holdTimeline,
					exits: { nodes: events.filter((event) => !comment(event)) },
					landingComments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: events.filter(comment) },
					reactions: { nodes: reactions },
					commits: {
						nodes: [
							{
								commit: {
									oid: head,
									committedDate: "2026-10-07T11:30:00Z",
									statusCheckRollup:
										checks === null ? null : { state: "FAILURE", ...(checks ? { contexts: checks } : {}) },
								},
							},
						],
					},
					...(reviews ? { reviews } : {}),
					...(threads ? { reviewThreads: threads } : {}),
					...extra,
				},
			},
		},
	};
}

export function run(name: string, status: string, conclusion: string | null, isRequired: boolean) {
	return {
		__typename: "CheckRun",
		name,
		status,
		conclusion,
		detailsUrl: `https://github.com/example/project/actions/runs/1/job/${name}`,
		isRequired,
	};
}

export function review(login: string, state: string, commit: string | null, id: number, reactions: Node[] = []) {
	return {
		author: { login },
		state,
		submittedAt: `2026-10-07T12:0${id}:00Z`,
		url: `${URL_}#pullrequestreview-${id}`,
		commit: commit === null ? null : { oid: commit },
		reactions: { nodes: reactions },
	};
}

export function thread(id: string, isResolved: boolean, line: number | null = 3, author = "reviewer") {
	return {
		id,
		isResolved,
		isOutdated: line === null,
		path: "src/a.ts",
		line,
		originalLine: 2,
		comments: { nodes: [{ author: { login: author }, url: `${URL_}#discussion_r${id}` }] },
	};
}

export function setup(
	bodies: unknown[],
	options: {
		now?: number;
		holdFields?: Node;
		eventPages?: { rows: Node[]; next?: string }[];
		/** Pages of the head repository's activity, newest first. */
		activity?: { rows: Node[]; next?: string; status?: number }[];
		warnings?: string[];
		/** The base-to-head diff per compared head, or the status GitHub refuses it with. */
		diffs?: Record<string, string | number>;
		/** The paths every base-to-head comparison lists as changed; none by default. */
		files?: string[];
		/** The PR's reviews, threads, and comments as the signal reader reads them; none by default. */
		signals?: Node;
		/** The accounts that post a commit status the base requires on the head; none by default. */
		requiredBy?: string[];
		/** The base's active ruleset rules. */
		rules?: Node[];
		/** The base branch is gone, so reading it fails. */
		noBase?: boolean;
		/** The head's workflow runs, as `GET /actions/runs` lists them. */
		runs?: Node[];
		/**
		 * The latest `quest review` status on each commit of the PR, the later listed the later set; none by default.
		 */
		statuses?: Record<string, Node>;
		/** Earlier timeline pages, newest first, under the key the query asks for. */
		earlier?: Node[];
		history?: Record<string, Node[]>;
		formerHeads?: Record<string, string[] | null>;
		/** The status GitHub refuses every merge-base compare with, instead of naming `MERGE_BASE`. */
		mergeBase?: number;
		/** Each login's permission on the repository, or the status GitHub refuses it with; by default `maintainer` is an admin. */
		permissions?: Record<string, string | number>;
		/** The App each issue comment was posted through, by the comment's ID, as REST gives it. */
		commentApps?: Record<string, number>;
		/** The PR author's login, as REST gives it; `maintainer` by default. */
		author?: string;
		/** Whether the head only merged the base since a review; by default every commit is an ordinary one. */
		baseMergeReaches?: GitHubReadDependencies["baseMergeReaches"];
		/** A real repository answering commit, tree, branch, and comparison requests first. */
		git?: (url: URL, init?: RequestInit) => Promise<Response | undefined>;
	} = {},
) {
	const queries: Record<string, unknown>[] = [];
	const texts: string[] = [];
	const holdQueries: Record<string, unknown>[] = [];
	const eventRequests: string[] = [];
	let last: ReturnType<typeof pull> | undefined;
	const eventPages = [...(options.eventPages ?? [])];
	const activityPages = [...(options.activity ?? [])];
	const activityRequests: string[] = [];
	const permissionRequests: string[] = [];
	const commentRequests: string[] = [];
	type Body = ReturnType<typeof pull> | { errors: unknown[] };
	const withHoldFields = (body: Body): Body => {
		if ("errors" in body) return body;
		const current = body.data.repository.pullRequest;
		if (current === null || typeof current !== "object" || Array.isArray(current)) return body;
		const fields = options.holdFields ?? {};
		const timelineItems =
			fields.timelineItems === undefined
				? current.timelineItems
				: { ...(current.timelineItems as Node), ...(fields.timelineItems as Node) };
		const pullRequest = { ...current, ...fields, timelineItems };
		return {
			...body,
			data: { ...body.data, repository: { ...body.data.repository, pullRequest } },
		} as ReturnType<typeof pull>;
	};
	const deps: GitHubReadDependencies = {
		readToken: "test-token",
		quota: "wait",
		now: () => options.now ?? 0,
		sleep: async () => {},
		warn: (message) => options.warnings?.push(message),
		baseMergeReaches: options.baseMergeReaches ?? (async () => false),
		fetch: async (url, init) => {
			const path = new URL(String(url));
			const routed = await options.git?.(path, init);
			if (routed) return routed;
			if (path.pathname === "/repos/example/project/git/ref/heads/main")
				return Response.json({ object: { sha: MERGE_BASE } });
			if (path.pathname === "/repos/example/project/pulls/1")
				return Response.json({
					body: "Summary.",
					user: { login: options.author ?? "maintainer", type: "User" },
					author_association: "NONE",
					base: { repo: { id: 1 } },
					head: { repo: { id: 1 } },
				});
			if (path.pathname === "/repos/fork/project/activity") {
				activityRequests.push(`${path.pathname}${path.search}`);
				const page = activityPages.shift();
				if (!page) return Response.json({ message: "Not Found" }, { status: 404 });
				if (page.status === 403)
					return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
				return Response.json(page.rows, { headers: page.next ? { Link: `<${page.next}>; rel="next"` } : {} });
			}
			// Ruleset workflows name their repository by ID: 1 is this one, 2 another.
			if (path.pathname === "/repositories/1") return Response.json({ full_name: "example/project" });
			if (path.pathname === "/repositories/2") return Response.json({ full_name: "example/policies" });
			if (path.pathname === "/repos/example/project/branches/main")
				return options.noBase
					? Response.json({ message: "Branch not found" }, { status: 404 })
					: Response.json({ protection: { enabled: false } });
			if (path.pathname === "/repos/example/project/rules/branches/main") return Response.json(options.rules ?? []);
			if (path.pathname === "/repos/example/project/actions/runs") {
				if (!options.runs) throw new Error("unexpected workflow run request");
				return Response.json({ total_count: options.runs.length, workflow_runs: options.runs });
			}
			const history = /^\/repos\/example\/project\/commits\/([0-9a-f]{40})\/statuses$/.exec(path.pathname);
			if (history) return Response.json(options.history?.[history[1]!] ?? []);
			const compare = /^\/repos\/example\/project\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(path.pathname);
			if (compare && new Headers(init?.headers).get("Accept") !== "application/vnd.github.diff")
				return options.mergeBase === undefined
					? Response.json({
							merge_base_commit: { sha: MERGE_BASE },
							files: (options.files ?? []).map((filename) => ({ filename })),
						})
					: Response.json({ message: "refused" }, { status: options.mergeBase });
			if (compare) {
				const diff = options.diffs?.[compare[1]!];
				if (diff === undefined) throw new Error("unexpected compare request");
				return typeof diff === "number" ? Response.json({ message: "No diff" }, { status: diff }) : new Response(diff);
			}
			const collaboratorMatch = /^\/repos\/example\/project\/collaborators\/([^/]+)\/permission$/.exec(path.pathname);
			if (collaboratorMatch) {
				const login = decodeURIComponent(collaboratorMatch[1]!);
				permissionRequests.push(login);
				return collaboratorPermission((options.permissions ?? { maintainer: "admin" })[login]);
			}
			const comment = /^\/repos\/example\/project\/issues\/comments\/(\d+)$/.exec(path.pathname);
			if (comment) {
				commentRequests.push(comment[1]!);
				const id = options.commentApps?.[comment[1]!];
				return Response.json({ performed_via_github_app: id === undefined ? null : { id } });
			}
			if (path.pathname !== "/graphql") {
				expect(path.pathname).toBe("/repos/example/project/issues/1/events");
				eventRequests.push(String(url));
				const page = eventPages.shift();
				if (!page) throw new Error("unexpected event request");
				return Response.json(page.rows, { headers: page.next ? { Link: `<${page.next}>; rel="next"` } : {} });
			}
			const request = JSON.parse(String(init?.body));
			if (request.query.includes("query EarlierTimeline(")) {
				const pullRequest = options.earlier?.shift();
				if (pullRequest === undefined) throw new Error("unexpected earlier timeline request");
				return Response.json({ data: { repository: { pullRequest } } });
			}
			// A batch reads every PR's first page of state at once, as the next state read would.
			if (request.query.includes("query PullStates(")) {
				queries.push(request.variables);
				texts.push(request.query);
				const original = bodies.shift() as Body | undefined;
				const body = original === undefined ? undefined : withHoldFields(original);
				if (body === undefined) throw new Error("unexpected request");
				if ("errors" in body) return Response.json(body);
				last = body;
				return Response.json({ data: { repository: { p1: body.data.repository.pullRequest } } });
			}
			const batch = /query (HoldOwnerships|ReviewStatusPages)\(/.test(request.query);
			if (!batch && request.query.includes("p1: pullRequest(number: 1)")) {
				if (!last) throw new Error("signals read before PR state");
				const head = last.data.repository.pullRequest.headRefOid;
				const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
				return Response.json({
					data: {
						repository: {
							p1: {
								headRefOid: head,
								commits: { nodes: [{ commit: { oid: head, committedDate: "2026-10-16T00:00:00Z" } }] },
								reviews: empty,
								reviewThreads: empty,
								comments: empty,
								...options.signals,
							},
						},
					},
				});
			}
			if (request.query.includes("query RequiredPostersBatch(")) {
				const nodes = (options.requiredBy ?? []).map((login) => ({
					__typename: "StatusContext",
					isRequired: true,
					creator: login.endsWith("[bot]")
						? { __typename: "Bot", login: login.slice(0, -5) }
						: { __typename: "User", login },
				}));
				const contexts = { pageInfo: { hasNextPage: false, endCursor: null }, nodes };
				const entries: Record<string, unknown> = {};
				for (const match of request.query.matchAll(/\b(c\d+): object\(oid: \$o\d+\)/g))
					entries[match[1]!] = { statusCheckRollup: { contexts } };
				return Response.json({ data: { repository: entries } });
			}
			if (request.query.includes("query RequiredPosters(")) {
				const nodes = (options.requiredBy ?? []).map((login) => ({
					__typename: "StatusContext",
					isRequired: true,
					creator: login.endsWith("[bot]")
						? { __typename: "Bot", login: login.slice(0, -5) }
						: { __typename: "User", login },
				}));
				const contexts = { pageInfo: { hasNextPage: false, endCursor: null }, nodes };
				return Response.json({ data: { repository: { object: { statusCheckRollup: { contexts } } } } });
			}
			if (request.query.includes("query ReviewRewrites(")) {
				const nodes = Object.keys(options.formerHeads ?? {}).map((oid) => ({
					beforeCommit: oid === "missing" ? null : { oid },
				}));
				const timelineItems = { nodes, pageInfo: { hasPreviousPage: false } };
				return Response.json({
					data: { repository: { pullRequest: { timelineItems } } },
				});
			}
			if (request.query.includes("query FormerReviews(")) {
				const nodes = options.formerHeads![request.variables.head]?.map((oid) => ({
					oid,
					status: { context: { id: oid } },
				}));
				const commits = { nodes, pageInfo: { hasPreviousPage: false } };
				return Response.json({
					data: {
						repository: {
							pullRequest: { baseRef: { compare: nodes ? { commits } : null } },
						},
					},
				});
			}
			const tiers = request.query.includes("query ReviewStatusPages(");
			if (tiers || request.query.includes("query ReviewStatuses(")) {
				// A later entry was set later, unless the status names its own time.
				const nodes = Object.entries(options.statuses ?? {})
					.filter(([, status]) => status !== null)
					.map(([oid, status], index) => ({
						commit: {
							oid,
							status: {
								context: {
									createdAt: `2026-10-07T12:00:${String(index).padStart(2, "0")}Z`,
									...status,
								},
							},
						},
					}));
				const commits = { commits: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes } };
				return Response.json({ data: { repository: tiers ? { p1: commits } : { pullRequest: commits } } });
			}
			const holds = request.query.includes("query HoldOwnerships(");
			if (holds || request.query.includes("query HoldOwnership(")) {
				holdQueries.push(request.variables);
				if (!last) throw new Error("ownership read before PR state");
				const row = last.data.repository.pullRequest;
				const events = (row.timelineItems as { nodes: Node[] }).nodes.filter((event) =>
					["LabeledEvent", "AutoMergeEnabledEvent", "AddedToMergeQueueEvent"].includes(String(event.__typename)),
				);
				const read = {
					...row,
					timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: events },
					...options.holdFields,
				};
				return Response.json({
					data: { repository: holds ? { p1: read } : { id: "R", active: null, awaitingPick: null, pullRequest: read } },
				});
			}
			queries.push(request.variables);
			texts.push(request.query);
			const original = bodies.shift() as Body | undefined;
			if (original === undefined) throw new Error("unexpected request");
			const body = withHoldFields(original);
			if ("data" in body) last = body;
			return Response.json(body);
		},
	};
	return { deps, queries, texts, holdQueries, eventRequests, activityRequests, permissionRequests, commentRequests };
}

/**
 * A `quest review` status on `sha` as GitHub's GraphQL `StatusContext` gives it, its target the diff from
 * `MERGE_BASE`, set by `login` of GraphQL type `kind`.
 */
export function reviewStatus(state: string, description: string, sha: string, login = "maintainer", kind = "User") {
	const targetUrl = reviewTarget({ owner: "example", repo: "project" }, MERGE_BASE, sha);
	return { id: `SC_${sha.slice(0, 8)}`, state, description, targetUrl, creator: { __typename: kind, login } };
}
