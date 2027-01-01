// Pull requests.

import { contextPage } from "./checks";
import { filesOf } from "./contents";
import { forbidden, json, notFound, type Query, type Route } from "./route";
import {
	actor,
	defaultOf,
	headOf,
	holderOf,
	nodeId,
	type Pull,
	page,
	type Repo,
	tipOf,
	updatedAt,
	upstream,
} from "./world";

export const mergeState = (pull: Pull) => pull.merge ?? (pull.draft ? "DRAFT" : "BLOCKED");

export function autoMergeRequest(pull: Pull) {
	return pull.landing
		? {
				enabledBy: pull.autoMerge?.enabledBy,
				enabledAt: pull.autoMerge?.enabledAt ?? updatedAt,
				commitBody: pull.autoMerge?.commitBody ?? "",
			}
		: null;
}

/** The `quest review` commit status on a pull request's head, which only a run named so reports. */
function reviewStatus(repo: Repo, pull: Pull) {
	const run = [...(pull.runs ?? [])]
		.reverse()
		.find(
			(run) => run.context && run.name === "quest review" && (run.commit ?? headOf(repo, pull)) === headOf(repo, pull),
		);
	return run ? { context: { state: run.conclusion, description: "Review: findings open" } } : null;
}

/** A pull request as `quest land` reads its queue: auto-merge, head, reviews, and checks. */
function queueTarget(repo: Repo, pull: Pull) {
	return {
		id: nodeId(repo, pull),
		number: pull.number,
		url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
		title: pull.title,
		isDraft: !!pull.draft,
		headRefName: pull.branch,
		headRefOid: headOf(repo, pull),
		maintainerCanModify: !!pull.maintainerCanModify,
		reviewDecision: pull.review,
		headRepository: pull.headDeleted ? null : { nameWithOwner: holderOf(repo, pull) },
		autoMergeRequest: autoMergeRequest(pull),
		commits: {
			nodes: [
				{
					commit: {
						oid: headOf(repo, pull),
						statusCheckRollup: pull.checks && { contexts: contextPage(repo, pull, null) },
					},
				},
			],
		},
	};
}

// A contributor's fork is readable as a PR head, but has no App installation.
const headRepo = (repo: Repo, pull: Pull) =>
	pull.contributor
		? {
				id: repo.id * 10 + 1,
				name: repo.name,
				full_name: `${pull.contributor}/${repo.name}`,
				owner: { login: pull.contributor },
			}
		: { id: repo.id, name: repo.name, full_name: `${repo.owner}/${repo.name}`, owner: { login: repo.owner } };
const restPull = (repo: Repo, pull: Pull) => ({
	number: pull.number,
	node_id: nodeId(repo, pull),
	html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
	state: pull.closed ? "closed" : "open",
	merged: pull.merged ?? false,
	merged_at: pull.merged ? updatedAt : null,
	merge_commit_sha: pull.mergeCommit ?? null,
	mergeable: pull.mergeable !== undefined ? pull.mergeable : pull.merge !== "DIRTY",
	mergeable_state: pull.mergeableState ?? (pull.merge === "DIRTY" ? "dirty" : "clean"),
	title: pull.title,
	body: pull.body ?? "",
	labels: (pull.labels ?? []).map((name) => ({ name })),
	draft: !!pull.draft,
	user: { login: pull.author, type: actor(pull.author).__typename },
	author_association: pull.association ?? (pull.contributor ? "NONE" : "OWNER"),
	created_at: new Date(pull.createdAt ?? Date.parse(updatedAt)).toISOString(),
	base: {
		ref: pull.base ?? defaultOf(repo),
		repo: { ...headRepo(repo, { ...pull, contributor: undefined }), default_branch: defaultOf(repo) },
	},
	head: { ref: pull.branch, sha: headOf(repo, pull), repo: pull.headDeleted ? null : headRepo(repo, pull) },
});

/** Pull requests and the files they change. */
export function pullRoutes({ world, repo, tail, method, url, body, writes }: Route): Response | null {
	if (tail === "/pulls" && method === "GET") {
		const head = url.searchParams.get("head");
		const state = url.searchParams.get("state") ?? "open";
		const found = repo.pulls.filter((pull) => {
			const owner = headRepo(repo, pull).owner.login;
			return (state === "all" || state === (pull.closed ? "closed" : "open")) && `${owner}:${pull.branch}` === head;
		});
		// Newest first, as GitHub lists them.
		return json(found.reverse().map((pull) => restPull(repo, pull)));
	}
	if (tail === "/pulls" && method === "POST") {
		if (!writes("pull_requests")) return forbidden();
		const [prefix, qualified] = String(body.head).split(":");
		const owner = qualified === undefined ? repo.owner : prefix;
		const branch = qualified ?? prefix;
		if (owner !== repo.owner || !branch || body.base !== defaultOf(repo) || !upstream(repo, branch))
			return json({ message: "Validation Failed: head is invalid" }, 422);
		if (repo.pulls.some((pull) => !pull.closed && !pull.contributor && pull.branch === branch))
			return json({ message: `A pull request already exists for ${body.head}.` }, 422);
		const pull: Pull = {
			number: Math.max(0, ...repo.issues.map((i) => i.number), ...repo.pulls.map((p) => p.number)) + 1,
			title: body.title,
			author: `${world.app.slug}[bot]`,
			body: body.body,
			branch,
			draft: !!body.draft,
			checks: null,
			review: null,
			createdAt: Date.now(),
		};
		repo.pulls.push(pull);
		return json(restPull(repo, pull), 201);
	}
	// A branch as its pull request's author created it, unless the world lists its pushes.
	if (tail === "/activity" && method === "GET") {
		const branch = url.searchParams.get("ref")?.replace("refs/heads/", "");
		const pull = repo.pulls.find((each) => each.branch === branch && !each.contributor);
		if (!pull) return json([]);
		const created = { type: "branch_creation", before: "0".repeat(40), after: headOf(repo, pull), by: pull.author };
		return json(
			(pull.pushes ?? [created]).map(({ type, before, after, by }) => ({
				activity_type: type,
				before,
				after,
				timestamp: updatedAt,
				actor: { login: by, type: actor(by).__typename },
			})),
		);
	}
	const item = tail.match(/^\/pulls\/(\d+)$/);
	if (item) {
		const pull = repo.pulls.find((p) => String(p.number) === item[1]);
		if (!pull) return notFound();
		if (method === "PATCH") {
			if (!writes("pull_requests")) return forbidden();
			if (typeof body.title === "string") pull.title = body.title;
			if (typeof body.body === "string") pull.body = body.body;
			if (body.state === "closed") {
				pull.closed = true;
				pull.landing = pull.queued = false;
				pull.autoMerge = undefined;
			}
			if (body.state === "open") pull.closed = false;
		}
		return json(restPull(repo, pull));
	}
	// The files a pull request changes against its base's tip, one page of up to 100.
	const changed = tail.match(/^\/pulls\/(\d+)\/files$/);
	if (changed && method === "GET") {
		const pull = repo.pulls.find((p) => String(p.number) === changed[1]);
		if (!pull) return notFound();
		const tree = (sha: string | undefined) => (sha ? filesOf(repo, repo.commits[sha]?.tree ?? "") : {});
		const before = tree(repo.branches[pull.base ?? defaultOf(repo)]);
		const after = tree(headOf(repo, pull));
		const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])]
			.filter((path) => before[path] !== after[path])
			.sort();
		const at = Number(url.searchParams.get("page") ?? 1);
		const size = Number(url.searchParams.get("per_page") ?? 30);
		return json(paths.slice((at - 1) * size, at * size).map((filename) => ({ filename })));
	}
	return null;
}

/** A pull request by node ID, or marking it ready. */
export function pullNodes({ world, scope, writes, query, variables }: Query): Response | null {
	if (query.includes("markPullRequestReadyForReview")) {
		for (const repo of world.repos)
			for (const pull of repo.pulls)
				if (nodeId(repo, pull) === variables.id) {
					if (!scope.repositories.has(`${repo.owner}/${repo.name}`) || !writes("pull_requests"))
						return json({ errors: [{ type: "FORBIDDEN" }] });
					pull.draft = false;
					return json({ data: { markPullRequestReadyForReview: { clientMutationId: null } } });
				}
		return json({ errors: [{ type: "NOT_FOUND" }] });
	}
	// A pull request by node ID.
	if (query.includes("node(id:")) {
		for (const repo of world.repos)
			for (const pull of repo.pulls)
				if (nodeId(repo, pull) === variables.id) {
					if (!scope.repositories.has(`${repo.owner}/${repo.name}`)) return json({ errors: [{ type: "NOT_FOUND" }] });
					// Linked issues need the token's issues permission, as GitHub's do.
					if (query.includes("closingIssuesReferences") && !scope.permissions.issues)
						return json({
							errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
						});
					return json({
						data: {
							node: {
								number: pull.number,
								title: pull.title,
								body: pull.body ?? "",
								author: pull.author
									? {
											login: pull.author,
											databaseId: world.users.find((user) => user.login === pull.author)?.id,
										}
									: null,
								repository: { nameWithOwner: `${repo.owner}/${repo.name}` },
								state: pull.merged ? "MERGED" : pull.closed ? "CLOSED" : "OPEN",
								isDraft: !!pull.draft,
								baseRefName: pull.base ?? defaultOf(repo),
								headRefOid: headOf(repo, pull),
								headRefName: pull.branch,
								merged: !!pull.merged,
								mergeStateStatus: mergeState(pull),
								reviewDecision: pull.review,
								mergeQueueEntry: pull.queued ? { enqueuedAt: updatedAt } : null,
								labels: { nodes: (pull.labels ?? []).map((name) => ({ name })) },
								headRepository: pull.headDeleted ? null : { nameWithOwner: holderOf(repo, pull) },
								autoMergeRequest: autoMergeRequest(pull),
								commits: { nodes: [{ commit: { oid: headOf(repo, pull), status: reviewStatus(repo, pull) } }] },
								closingIssuesReferences: {
									totalCount: (pull.closes ?? []).length,
									nodes: (pull.closes ?? []).map((number) => ({
										number,
										state: repo.issues.find((issue) => issue.number === number)?.closed ? "CLOSED" : "OPEN",
										repository: { nameWithOwner: `${repo.owner}/${repo.name}` },
									})),
								},
								reviewThreads: page(
									(pull.threads ?? []).map((thread) => ({
										isResolved: !!thread.resolved,
									})),
								),
							},
						},
					});
				}
		return json({ errors: [{ type: "NOT_FOUND" }] });
	}
	return null;
}

/** A branch's closed pull requests, and a base's queue. */
export function pullQueries(repo: Repo, { query, variables }: Query): Response | null {
	if (query.includes("query ClosedPulls(")) {
		const nodes = repo.pulls
			.filter((p) => p.closed && p.branch === variables.branch)
			.map((p) => ({
				...queueTarget(repo, p),
				state: p.merged ? "MERGED" : "CLOSED",
				baseRefName: p.base ?? defaultOf(repo),
				mergeCommit: p.mergeCommit ? { oid: p.mergeCommit } : null,
			}));
		return json({ data: { repository: { pullRequests: page(nodes) } } });
	}
	if (query.includes("queue:pullRequests(")) {
		const queued = repo.pulls.filter((pull) => !pull.closed && variables.base === defaultOf(repo));
		return json({
			data: {
				repository: {
					ref: variables.qualified === `refs/heads/${defaultOf(repo)}` ? { target: { oid: tipOf(repo) } } : null,
					queue: page(queued.map((pull) => queueTarget(repo, pull))),
				},
			},
		});
	}
	return null;
}
