import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";

// Helpers the review test files share; review.test.ts and review-*.test.ts are one suite split so
// `bun test --parallel` runs its files in separate workers.

import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { parseReviews, type ReviewUpload } from "@kixel-ai/quest-core/reviews";
import { gitRoutes } from "@kixel-ai/quest-core/test/git-history";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { stubEnv, stubGlobal } from "@kixel-ai/quest-test-support/stubs";
import { git, KIXEL, write } from "./review-fakes";

// Codex prints its reset in the local time zone, which this process shares.
export const codexReset = new Date(2026, 10, 5, 15, 15).toISOString().replace(".000Z", "Z");

/**
 * Point the fixture's origin at `acme/widget` on GitHub, still fetched from its local copy, and answer the
 * API with `pulls` as the open PRs from `acme:<branch>` into main. With `fork`, `acme/widget` is a fork of
 * `upstream/widget`, whose root holds the quest tree, and the PRs are upstream's. Returns the PR bodies
 * each PATCH wrote.
 */
/** An open PR from `feature` into `main`, from `acme/widget` unless `head` names another repository. */
export type FakePull = {
	number: number;
	body: string | null;
	head?: string;
	branch?: string;
	sha?: string;
	/** Its author, an owner of `acme/widget` named acme by default. */
	author?: { login: string; association: string };
	/** Its base branch, main by default. */
	base?: string;
};

/** A PR comment or review as GitHub's REST API lists it, `created_at` for a comment and `submitted_at` for a review. */
export type GitHubComment = {
	author_association?: string;
	body: string;
	user: { login: string; type: string };
	created_at?: string;
	submitted_at?: string;
};

export function onGitHub(
	repo: string,
	pulls: FakePull[],
	fork = false,
	/** The fork's own open PRs, from `acme/widget` into itself, when `fork` is set. */
	forkPulls: FakePull[] = [],
): { body: string }[] & {
	statuses: { sha: string; state: string; context: string; description: string; target_url: string }[];
	/** The repository each of `statuses` was set in. */
	attestedIn: string[];
	liveForkTip: string | undefined;
	/** The fork's base tip on GitHub, by default the checkout's fetched one. */
	forkBaseTip: string | undefined;
	/** Whether GitHub refuses the token's statuses, as for a user who cannot push. */
	forbidden: boolean;
	/** Per-repository `permissions.push` reported by `GET /repos/<owner>/<repo>`, when set. */
	pushAccess: Record<string, boolean>;
	privateFork: boolean;
	/** PRs the cleanup query can distinguish from an unmerged closure. */
	merged: Set<number>;
	/** How many times upstream's PRs were listed. */
	upstreamLists: number;
	/** Called as upstream's PRs are listed, with the count so far, to change them between a run's reads. */
	listing: ((count: number) => void) | undefined;
	/** The repositories Kixel Quest serves. */
	served: string[];
	posts: ReviewUpload[];
	/** The runs Kixel Quest says any host recorded on the PR, oldest first. */
	attempts: ReviewAttempt[];
	/** Optional data an older server includes in review progress. */
	legacyReplay?: unknown;
	/** Each login's permission on the repository, as GitHub answers its lookup; unnamed ones are refused. */
	permissions: Record<string, string>;
	/** Who GitHub's GraphQL names as having set every status. */
	setter: string;
	/** The PR's issue comments, as GitHub's REST API lists them. */
	comments: GitHubComment[];
	/** The PR's reviews, as GitHub's REST API lists them. */
	reviews: GitHubComment[];
	/** The PR's inline review comments, as GitHub's REST API lists them. */
	inline: (GitHubComment & { path: string; line: number | null })[];
} {
	const upstreamPulls = pulls;
	const local = git(repo, "remote", "get-url", "origin");
	git(repo, "remote", "set-url", "origin", "https://github.com/acme/widget.git");
	git(repo, "config", `url.${local}.insteadOf`, "https://github.com/acme/widget.git");
	const owner = fork ? "upstream" : "acme";
	const writes = Object.assign([] as { body: string }[], {
		statuses: [] as { sha: string; state: string; context: string; description: string; target_url: string }[],
		attestedIn: [] as string[],
		posts: [] as ReviewUpload[],
		attempts: [] as ReviewAttempt[],
		legacyReplay: undefined as unknown,
		liveForkTip: undefined as string | undefined,
		forkBaseTip: undefined as string | undefined,
		forbidden: false,
		privateFork: false,
		merged: new Set<number>(),
		pushAccess: {} as Record<string, boolean>,
		upstreamLists: 0,
		listing: undefined as ((count: number) => void) | undefined,
		served: [`${fork ? "upstream" : "acme"}/widget`],
		permissions: {} as Record<string, string>,
		setter: "acme",
		comments: [] as GitHubComment[],
		reviews: [] as GitHubComment[],
		inline: [] as (GitHubComment & { path: string; line: number | null })[],
	});
	// When GitHub set each of `writes.statuses`; one a test adds itself was set as it is listed.
	const created: string[] = [];
	const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
	const info = (login: string, parent: string | null) => ({
		id: login === "acme" ? 3001 : login === "upstream" ? 3002 : 3003,
		owner: { login },
		name: "widget",
		fork: parent !== null,
		private: login === "acme" && writes.privateFork,
		...(parent === null ? {} : { parent: { owner: { login: parent }, name: "widget", private: false } }),
		default_branch: "main",
		clone_url: `https://github.com/${login}/widget.git`,
		ssh_url: `git@github.com:${login}/widget.git`,
		...(`${login}/widget` in writes.pushAccess ? { permissions: { push: writes.pushAccess[`${login}/widget`] } } : {}),
	});
	stubEnv("GH_TOKEN", "token");
	const objects = gitRoutes(repo, "acme/widget");
	const baseTip = git(repo, "rev-parse", "origin/main");
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.origin === KIXEL) {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
			if (url.pathname === "/ingest/repositories") return json({ repositories: writes.served });
			if (url.pathname === "/ingest/github-token") return json({}, 404);
			// Nobody has written the PR yet.
			if (url.pathname === "/ingest/pr-state")
				return json({
					holds: [],
					writers: [{ models: [], arm: null, cohort: null }],
					progress: [{ attempts: writes.attempts, skipped: false, replay: writes.legacyReplay }],
				});
			if (url.pathname === "/ingest/reviews" && init?.method === "POST") {
				const upload = parseReviews(JSON.parse(String(init.body)));
				writes.posts.push(upload);
				return json({ runs: upload.runs.length, outcomes: upload.outcomes.length });
			}
		}
		// GitHub follows a renamed repository's former name.
		if (url.pathname === "/repos/acme/widget" || url.pathname === "/repos/acme/widget-old")
			return json(info("acme", fork ? "upstream" : null));
		if (url.pathname === "/repos/upstream/widget") return json(info("upstream", null));
		if (url.pathname.startsWith("/repos/upstream/widget/contents/"))
			return url.pathname.endsWith("/contents/quest/README.md") ? json({}) : json({}, 404);
		if (url.pathname === "/graphql") {
			const { query, variables } = JSON.parse(String(init?.body));
			const { owner: at, number } = variables;
			const pulls = at === owner ? upstreamPulls : forkPulls;
			const listed = (): FakePull[] => [
				...pulls,
				{ number: 90, body: "other", branch: "other" },
				{ number: 91, body: "other", base: "release" },
			];
			const result = (repository: object) => json({ data: { repository } });
			if (query.includes("reviewThreads(first:")) {
				const number = Number(/p(\d+): pullRequest/.exec(query)![1]);
				const headRefOid = listed().find((p) => p.number === number)!.sha ?? "0".repeat(40);
				const page = (nodes: object[]) => ({ nodes, pageInfo: { hasNextPage: false } });
				const comment = (row: GitHubComment) => ({
					body: row.body,
					author: { __typename: row.user.type, login: row.user.login },
					authorAssociation: row.author_association ?? "COLLABORATOR",
					createdAt: row.created_at,
					submittedAt: row.submitted_at,
				});
				return result({
					[`p${number}`]: {
						headRefOid,
						commits: page([{ commit: { oid: headRefOid } }]),
						comments: page(writes.comments.map(comment)),
						reviews: page(writes.reviews.map(comment)),
						reviewThreads: page(
							writes.inline.map((row) => ({
								path: row.path,
								line: row.line,
								comments: page([comment(row)]),
							})),
						),
					},
				});
			}
			if (query.includes("query QuestParent("))
				return result({ object: variables.file === "HEAD:quest/README.md" ? { oid: baseTip } : null });
			if (query.includes("query ReviewBase("))
				return result({ ref: { target: { oid: writes.liveForkTip ?? writes.forkBaseTip ?? baseTip } } });
			if (query.includes("query PullStates(")) {
				const asked = [...query.matchAll(/(p(\d+)): pullRequest/g)];
				const state = (n: number) =>
					listed().some((p) => p.number === n) ? "OPEN" : writes.merged.has(n) ? "MERGED" : "CLOSED";
				return result(Object.fromEntries(asked.map(([, p, n]) => [p, { state: state(Number(n)) }])));
			}
			if (query.includes("query ReviewPull(")) {
				const pr = pulls.find((p) => p.number === number);
				return result({
					nameWithOwner: `${at}/widget`,
					pullRequest: {
						number,
						state: pr ? "OPEN" : "CLOSED",
						headRefOid: pr?.sha,
						baseRefName: pr?.base ?? "main",
						body: pr?.body ?? "",
						author: { __typename: "User", login: pr?.author?.login ?? "acme" },
						authorAssociation: pr?.author?.association ?? "OWNER",
					},
				});
			}
			if (query.includes("query LandingComments("))
				return result({ pullRequest: { comments: { nodes: [], pageInfo: { hasNextPage: false } } } });
			if (query.includes("query OpenPulls(")) {
				if (at === owner) {
					writes.upstreamLists++;
					writes.listing?.(writes.upstreamLists);
				}
				const row = (p: FakePull) => ({
					number: p.number,
					title: "Work",
					body: p.body ?? "",
					url: `https://github.com/${at}/widget/pull/${p.number}`,
					headRefName: p.branch ?? "feature",
					headRepository: { nameWithOwner: p.head ?? "acme/widget" },
					headRefOid: p.sha ?? "0".repeat(40),
					baseRefName: p.base ?? "main",
					isDraft: false,
					createdAt: "2026-10-01T00:00:00Z",
					updatedAt: "2026-10-01T00:00:00Z",
				});
				return result({
					pullRequests: {
						pageInfo: { hasNextPage: false },
						nodes: listed().map(row),
					},
				});
			}
		}
		const at = /^\/repos\/(acme|upstream)\/widget\/pulls\/(\d+)$/.exec(url.pathname);
		const patched = at && (at[1] === owner || fork) ? [at[0], at[2]] : null;
		const holding = at?.[1] === owner ? pulls : forkPulls;
		if (patched && init?.method === "PATCH") {
			const { body } = JSON.parse(String(init.body)) as { body: string };
			writes.push({ body });
			holding.find((p) => p.number === Number(patched[1]))!.body = body;
			return json({});
		}
		const attested = /^\/repos\/(acme|upstream)\/widget\/statuses\/([0-9a-f]{40})$/.exec(url.pathname);
		if (attested && (attested[1] === owner || fork) && init?.method === "POST") {
			if (writes.forbidden) return json({ message: "Resource not accessible by integration" }, 403);
			writes.statuses.push({ sha: attested[2]!, ...JSON.parse(String(init.body)) });
			created[writes.statuses.length - 1] = new Date().toISOString();
			writes.attestedIn.push(`${attested[1]}/widget`);
			// Its id is its place among every status set, so each is told apart.
			return json({ id: writes.statuses.length, node_id: `SC_${writes.statuses.length}` }, 201);
		}
		const statusList = /^\/repos\/(acme|upstream)\/widget\/commits\/([0-9a-f]{40})\/statuses$/.exec(url.pathname);
		if (statusList && (init?.method ?? "GET") === "GET")
			return json(
				writes.statuses
					.slice()
					.map((status, i) => ({
						...status,
						id: i + 1,
						node_id: `SC_${i + 1}`,
						created_at: created[i] ?? new Date().toISOString(),
						creator: { type: "User", login: writes.setter },
					}))
					.filter((status) => status.sha === statusList[2])
					.reverse(),
			);
		const permissionMatch = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
		if (permissionMatch) {
			const login = decodeURIComponent(permissionMatch[1]!);
			return collaboratorPermission(writes.permissions[login] ?? 403);
		}
		// The land gate's reads: each commit's newest `quest review` status, set by `setter`.
		if (url.pathname === "/graphql") {
			const { query, variables } = JSON.parse(String(init?.body));
			if (query.includes("query ReviewPreflight(")) {
				const { owner: login, number, pull, branch } = variables;
				const data = info(login, fork && login === "acme" ? "upstream" : null);
				const pr = (login === owner ? upstreamPulls : forkPulls).find((p) => p.number === number);
				if (pull && !pr)
					return json({
						errors: [{ type: "NOT_FOUND", message: "missing PR" }],
					});
				const tip = {
					target: {
						oid: writes.forkBaseTip ?? baseTip,
					},
				};
				return json({
					data: {
						repository: {
							owner: data.owner,
							name: data.name,
							databaseId: data.id,
							isFork: data.fork,
							isPrivate: login === "acme" && writes.privateFork,
							parent: data.parent ? { ...data.parent, isPrivate: false } : null,
							ref: branch ? tip : null,
							pullRequest:
								pull && pr
									? {
											number,
											state: "OPEN",
											body: pr.body,
											baseRef: tip,
											baseRefName: pr.base ?? "main",
											headRefName: pr.branch ?? "feature",
											headRefOid: pr.sha,
											author: {
												__typename: "User",
												login: pr.author?.login ?? "acme",
											},
											authorAssociation: pr.author?.association ?? "OWNER",
										}
									: null,
						},
					},
				});
			}
			if (query.includes("query ReviewRewrites(")) {
				const timelineItems = { nodes: [], pageInfo: { hasPreviousPage: false } };
				return json({ data: { repository: { pullRequest: { timelineItems } } } });
			}
			if (query.includes("query ReviewStatuses(")) {
				const newest = new Map<string, Record<string, unknown>>();
				writes.statuses.forEach((status, i) => {
					newest.set(status.sha, {
						commit: {
							oid: status.sha,
							status: {
								context: {
									id: `SC_${i + 1}`,
									state: status.state.toUpperCase(),
									description: status.description,
									targetUrl: status.target_url,
									createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, i)).toISOString(),
									creator: { __typename: "User", login: writes.setter },
								},
							},
						},
					});
				});
				const nodes = [...newest.values()];
				const page = { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes };
				return json({ data: { repository: { pullRequest: { commits: page } } } });
			}
		}
		const mergeBase = /^\/repos\/acme\/widget\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(url.pathname);
		if (mergeBase && !fork)
			return json({ merge_base_commit: { sha: git(repo, "merge-base", "origin/main", mergeBase[1]!) } });
		// The gate's walk of the head's merges of the base reads its commits from the checkout.
		if (/^\/repos\/acme\/widget\/git\/(commits|trees|blobs)\//.test(url.pathname)) return (await objects(url, init))!;
		throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
	});
	return writes;
}

export const reviewersOf = (out: string) => out.split("\n").filter((line) => line.startsWith("reviewer "));

/** Push a commit that `change` makes to origin's main, returning its SHA. */
export function moveBase(repo: string, change: (dir: string) => void): string {
	const base = join(repo, "..", "base");
	git(repo, "worktree", "add", "-q", base, "origin/main");
	try {
		change(base);
		git(base, "add", "-A");
		git(base, "commit", "-qm", "move the base");
		git(base, "push", "-q", "origin", "HEAD:main");
		return git(base, "rev-parse", "HEAD");
	} finally {
		if (existsSync(base)) git(repo, "worktree", "remove", "--force", base);
	}
}

export function commit(repo: string, text: string) {
	write(repo, "src/lib.ts", text);
	git(repo, "commit", "-qam", "edit");
}

/** The outcomes of the findings Codex raised, since both fakes raise the same ones. */
export const codex = <T extends { harness?: string }>(outcomes: readonly T[] = []) =>
	outcomes.filter((each) => each.harness === "codex");
