import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retirement } from "@kixel-ai/quest-core/doc";
import type { Claim, OpenPull } from "@kixel-ai/quest-core/forge";
import { held, landedComment, landedHeads, landedMarker, QUEUE_APP } from "@kixel-ai/quest-github/claims";
import {
	GitHub,
	type GitHubDependencies,
	METADATA_TTL,
	memoryResponseCache,
	type ObjectValue,
} from "@kixel-ai/quest-github/client";
import { QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { permission } from "@kixel-ai/quest-github/permission";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import { destination, upstream as readUpstream } from "../src/pr/claims";
import { skipped } from "../src/pr/start";

const upstream = { owner: "example", repo: "project" };
const page = (nodes: object[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const result = (repository: object) => Response.json({ data: { repository } });
const fork = { owner: "someone", repo: "project" };

/** A GitHub whose repositories hold `refs` and `pulls`, keyed by `owner/repo`, recording each path it serves. */
function github(world: {
	refs: Record<string, Record<string, string>>;
	open: Record<string, object[]>;
	closed: Record<string, object[]>;
}) {
	const requested: string[] = [];
	const deps: GitHubDependencies = {
		token: "test-token",
		quota: "wait",
		now: () => 0,
		sleep: async () => undefined,
		warn: () => undefined,
		fetch: async (input, init) => {
			const url = new URL(String(input));
			requested.push(url.pathname + url.search);
			if (url.pathname === "/graphql") {
				const {
					variables: { owner, repo, branch },
				} = JSON.parse(String(init?.body));
				const name = `${owner}/${repo}`;
				const nodes =
					branch === undefined
						? world.open[name]
						: world.closed[name]?.filter((row) => (row as ObjectValue).headRefName === branch);
				return result({ pullRequests: page(nodes ?? []) });
			}
			const [, , owner, repo, ...rest] = url.pathname.split("/");
			const name = `${owner}/${repo}`;
			if (rest.length === 0) return Response.json({ default_branch: "main" });
			if (rest.join("/") === "git/matching-refs/heads/quest/")
				return Response.json(Object.entries(world.refs[name] ?? {}).map(([ref, sha]) => ({ ref, object: { sha } })));
			return new Response("not found", { status: 404 });
		},
	};
	return { client: new GitHub(deps), requested, deps };
}

const pull = (n: number, ref: string, created: string) => ({
	number: n,
	title: "Work",
	headRefName: ref,
	headRepository: { nameWithOwner: "someone/project" },
	headRefOid: "a".repeat(40),
	baseRefName: "main",
	isDraft: true,
	body: "",
	createdAt: created,
	updatedAt: created,
	url: `https://github.com/example/project/pull/${n}`,
});

test("held reads both sources' quest branches through GitHub when the caller passes no tips", async () => {
	const { client, requested } = github({
		refs: {
			"example/project": {
				"refs/heads/quest/m0/pushed": "a".repeat(40),
				"refs/heads/quest/m0/landed": "b".repeat(40),
			},
			"someone/project": { "refs/heads/quest/m0/forked": "c".repeat(40) },
		},
		open: {
			"someone/project": [pull(9, "quest/m0/opened", "2026-10-21T13:00:00Z")],
			"example/project": [pull(7, "quest/m0/opened", "2026-10-21T12:00:00Z")],
		},
		closed: {
			"example/project": [
				{
					headRefName: "quest/m0/landed",
					headRepository: { nameWithOwner: "example/project" },
					headRefOid: "b".repeat(40),
					baseRefName: "main",
					state: "MERGED",
					mergeCommit: { oid: "c".repeat(40) },
					url: "https://github.com/example/project/pull/3",
				},
			],
		},
	});
	const found = await held(client, { upstream: { repository: upstream }, fork: { repository: fork } }, [
		"quest/m0/pushed",
		"quest/m0/landed",
		"quest/m0/forked",
		"quest/m0/opened",
		"quest/m0/free",
	]);
	expect(found.claims.map((claim) => [claim.branch, claim.url])).toEqual([
		["quest/m0/forked", null],
		// The earliest open PR holds the claim, whichever repository it opened in.
		["quest/m0/opened", "https://github.com/example/project/pull/7"],
		["quest/m0/pushed", null],
	]);
	// A merged PR's head upstream holds nothing, and only the fork's landed branches are the claim's to replace.
	expect(found.landed).toEqual(new Map());
	expect(requested).toContain("/repos/example/project/git/matching-refs/heads/quest/");
	expect(requested).toContain("/repos/someone/project/git/matching-refs/heads/quest/");
});

test("held checks a fork branch's closed PR with the upstream repository reader", async () => {
	const branch = "quest/m0/landed";
	const tip = "c".repeat(40);
	const { client, deps } = github({
		refs: { "someone/project": { [`refs/heads/${branch}`]: tip } },
		open: { "example/project": [], "someone/project": [] },
		closed: {
			"example/project": [
				{
					headRefName: branch,
					headRepository: { nameWithOwner: "someone/project" },
					headRefOid: tip,
					baseRefName: "main",
					state: "MERGED",
					mergeCommit: { oid: "d".repeat(40) },
					url: "https://github.com/example/project/pull/3",
				},
			],
		},
	});
	const used: { token: string; query: string }[] = [];
	const reader = async (repository: { owner: string; repo: string }) =>
		new GitHub({
			...deps,
			token: repository.owner === "example" ? "upstream-app" : "fork-app",
			fetch: async (input, init) => {
				const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { query?: unknown });
				used.push({
					token: repository.owner === "example" ? "upstream-app" : "fork-app",
					query: String(body.query ?? ""),
				});
				return deps.fetch(input, init);
			},
		});
	const found = await held(
		client,
		{ upstream: { repository: upstream }, fork: { repository: fork } },
		[branch],
		reader,
	);
	expect(found.claims).toEqual([]);
	expect(found.landed).toEqual(new Map([[branch, tip]]));
	expect(used.filter(({ query }) => query.includes("ClosedPulls")).map(({ token }) => token)).toEqual(["upstream-app"]);
});

test("held reads no branches the caller already passed", async () => {
	const { client, requested } = github({ refs: {}, open: {}, closed: {} });
	const found = await held(client, { upstream: { repository: upstream, tips: new Map() } }, ["quest/m0/a"]);
	expect(found.claims).toEqual([]);
	expect(requested.some((path) => path.includes("matching-refs"))).toBe(false);
});

test("permission reads REST collaborator permissions directly without GraphQL", async () => {
	const paths: string[] = [];
	const rest: Record<string, string | number> = {
		owner: "admin",
		writer: "write",
		maintainer: "maintain",
		reader: "read",
		gone: 404,
		hidden: 403,
	};
	const github = new GitHub({
		token: "token",
		quota: "fail",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (input) => {
			const path = new URL(String(input)).pathname;
			paths.push(path);
			const direct = /^\/repos\/example\/project\/collaborators\/([^/]+)\/permission$/.exec(path);
			if (direct) return collaboratorPermission(rest[decodeURIComponent(direct[1]!)]);
			throw new Error(`unexpected request ${path}`);
		},
	});
	// Permission reads go straight to REST (ETag-cached, zero GraphQL points, and sees org owners on repo-scoped App tokens).
	expect(await permission(github, upstream, "owner")).toEqual({ kind: "write" });
	expect(await permission(github, upstream, "writer")).toEqual({ kind: "write" });
	expect(await permission(github, upstream, "maintainer")).toEqual({ kind: "write" });
	expect(await permission(github, upstream, "reader")).toEqual({ kind: "no-write", role: "read" });
	expect(await permission(github, upstream, "gone")).toEqual({ kind: "no-write", role: "no" });
	expect(await permission(github, upstream, "hidden")).toEqual({ unreadable: "Must have push access" });
	expect(paths).toEqual([
		"/repos/example/project/collaborators/owner/permission",
		"/repos/example/project/collaborators/writer/permission",
		"/repos/example/project/collaborators/maintainer/permission",
		"/repos/example/project/collaborators/reader/permission",
		"/repos/example/project/collaborators/gone/permission",
		"/repos/example/project/collaborators/hidden/permission",
	]);
});
test("held names a claim's author as a contributor only when GitHub says they cannot push", async () => {
	const permission: Record<string, number | string> = { writer: "write", reader: "read", gone: 404, hidden: 403 };
	const requested: string[] = [];
	const deps: GitHubDependencies = {
		token: "test-token",
		quota: "wait",
		now: () => 0,
		sleep: async () => undefined,
		warn: () => undefined,
		fetch: async (input) => {
			const url = new URL(String(input));
			requested.push(url.pathname);
			if (url.pathname.endsWith("/git/matching-refs/heads/quest/")) return Response.json([]);
			if (url.pathname === "/graphql") {
				return result({
					pullRequests: page(
						["writer", "reader", "reader", "gone", "hidden", null].map((name, n) => ({
							...pull(n + 1, `quest/m0/q${n + 1}`, "2026-10-21T12:00:00Z"),
							author: name === null ? null : { login: name },
						})),
					),
				});
			}
			const rest = /^\/repos\/example\/project\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
			if (rest) {
				const login = decodeURIComponent(rest[1]!);
				requested.push(login);
				return collaboratorPermission(permission[login]);
			}
			return Response.json([]);
		},
	};
	const found = await held(new GitHub(deps), { upstream: { repository: upstream } }, [
		"quest/m0/q1",
		"quest/m0/q2",
		"quest/m0/q3",
		"quest/m0/q4",
		"quest/m0/q5",
		"quest/m0/q6",
	]);
	// A reader or someone who is no collaborator is a contributor; a writer, an unreadable permission, or no user
	// in the listing is not named.
	expect(found.claims.map((claim) => claim.contributor)).toEqual([null, "reader", "reader", "gone", null, null]);
	// Each author's permission is read once.
	expect(requested.filter((path) => path === "reader")).toHaveLength(1);
});

test("skipped lists writers' claims alone, then each contributor's quests under one line with their newest activity", () => {
	const day = 24 * 60 * 60 * 1000;
	const now = 30 * day;
	const open = (number: number, branch: string, updated: number): OpenPull => ({
		number,
		title: "Work",
		url: `https://github.com/example/project/pull/${number}`,
		branch,
		base: "main",
		head: "someone/project",
		draft: true,
		created: 0,
		updated,
		handedBack: false,
		body: "",
	});
	const claim = (branch: string, pull: OpenPull | null, contributor: string | null): Claim => ({
		branch,
		url: pull?.url ?? null,
		pull,
		contributor,
	});
	const lines = skipped(
		["quest/m0/a.md", "quest/m0/b.md", "quest/m0/c.md", "quest/m0/d.md", "quest/m0/free.md"],
		[
			claim("quest/m0/a", open(1, "quest/m0/a", 10 * day), "zed"),
			claim("quest/m0/b", null, null),
			claim("quest/m0/c", open(3, "quest/m0/c", 29 * day), "zed"),
			claim("quest/m0/d", open(4, "quest/m0/d", 20 * day), "amy"),
		],
		now,
	);
	expect(lines).toEqual([
		"skipped quest/m0/b.md: held by branch quest/m0/b, with no open PR",
		"skipped 1 quest held by contributor amy, who cannot push to the upstream (last active 10 days ago):",
		"  quest/m0/d.md: https://github.com/example/project/pull/4 (draft, last active 10 days ago)",
		"skipped 2 quests held by contributor zed, who cannot push to the upstream (last active 24 hours ago):",
		"  quest/m0/a.md: https://github.com/example/project/pull/1 (draft, last active 20 days ago)",
		"  quest/m0/c.md: https://github.com/example/project/pull/3 (draft, last active 24 hours ago)",
	]);
});

test("a closed PR counts as landed only on the queue App's marker at the head it tested, with the commit on the base", async () => {
	const commit = "c".repeat(40);
	const tested = "d".repeat(40);
	const comments: object[] = [];
	const onBase = new Set([`${commit}...main`]);
	/** The Apps that posted a queue check on the tested head. */
	const queueChecks: string[] = [];
	const client = new GitHub({
		token: "test-token",
		quota: "fail",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (input, init) => {
			expect(new URL(String(input)).pathname).toBe("/graphql");
			const { query, variables } = JSON.parse(String(init?.body));
			if (query.includes("LandingComments") && variables.number === 4)
				return result({ pullRequest: { comments: page(comments) } });
			if (query.includes("QueueChecks") && variables.oid === tested)
				return result({
					object: {
						statusCheckRollup: {
							contexts: page(queueChecks.map((slug) => ({ name: QUEUE_CHECK, checkSuite: { app: { slug } } }))),
						},
					},
				});
			if (query.includes("LandingBase") && variables.base === "refs/heads/main")
				return result({
					ref: {
						compare: onBase.has(`${variables.commit}...main`)
							? { status: "BEHIND", headTarget: { oid: commit } }
							: null,
					},
				});
			throw Error(query);
		},
	});
	const row = (headRefOid: string, mergedAt: string | null = null) => ({
		number: 4,
		state: mergedAt ? "MERGED" : "CLOSED",
		headRefOid,
		baseRefName: "main",
	});
	const marker = landedComment("main", commit, tested, "https://example");
	const at = "2026-11-30T00:00:00Z";
	const landed = async (pull: ObjectValue) => (await landedHeads(client, upstream, pull)).length > 0;

	// GitHub's own mark needs no comment.
	expect(await landed(row("e".repeat(40), "2026-11-30T00:00:00Z"))).toBe(true);
	expect(await landed(row(tested))).toBe(false);
	// Anyone else's copy of the marker, a writer's included, is not the queue's.
	comments.push(
		{ author: { __typename: "User", login: QUEUE_APP }, body: marker, lastEditedAt: null },
		{ author: { __typename: "User", login: "kixel-quest" }, body: marker, lastEditedAt: null },
	);
	expect(await landed(row(tested))).toBe(false);
	// The queue's own comment counts only unedited, and only as its whole landing comment, not a line inside another.
	comments.push(
		{ author: { __typename: "Bot", login: "kixel-quest" }, body: marker, lastEditedAt: "2026-11-30T01:00:00Z" },
		{
			author: { __typename: "Bot", login: "kixel-quest" },
			body: `Removed: check\n${landedMarker(commit, tested)}`,
			lastEditedAt: null,
		},
	);
	expect(await landed(row(tested))).toBe(false);
	// Another App's receipt counts once that App's own queue checked the head it names, as a watcher's queue does.
	const watcher = { author: { __typename: "Bot", login: "gate" }, body: marker };
	comments.push({ ...watcher, lastEditedAt: null });
	queueChecks.push("other");
	expect(await landed(row(tested))).toBe(false);
	queueChecks.push("gate");
	expect(await landed(row(tested))).toBe(true);
	comments.pop();
	comments.push({ author: { __typename: "Bot", login: "kixel-quest" }, body: marker, lastEditedAt: null });
	// Both the tested head and the landed commit landed, so a local branch at either has nothing left.
	expect(await landedHeads(client, upstream, row(tested))).toEqual([tested, commit]);
	// The queue may move the head to the commit before GitHub refuses to mark it merged.
	expect(await landed(row(commit))).toBe(true);
	// A push after the queue tested the head holds work that did not land.
	expect(await landed(row("f".repeat(40)))).toBe(false);
	// Nor does a commit the base does not hold, as after a force-push rewrote it.
	onBase.clear();
	expect(await landed(row(tested))).toBe(false);
	// An open PR has not landed, whatever its comments say.
	onBase.add(`${commit}...main`);
	expect(await landed({ ...row(tested), state: "OPEN" })).toBe(false);
	// The queue moved the branch to the commit that landed, which GitHub then marked merged: the tested head landed too.
	const marked = { ...row(commit, at), mergeCommit: { oid: commit } };
	expect(await landedHeads(client, upstream, marked)).toEqual([tested, commit]);
	// A merge GitHub made itself names no queue's tested head, and reads no comments.
	expect(await landedHeads(client, upstream, { ...marked, mergeCommit: { oid: "e".repeat(40) } })).toEqual([commit]);
});

test("a target's push permission is read live, so a revocation cached metadata predates counts at once", async () => {
	let push = true;
	const sent: (string | null)[] = [];
	const deps = {
		token: "token",
		quota: "wait" as const,
		now: () => 0,
		sleep: async () => undefined,
		warn: () => undefined,
		cache: memoryResponseCache(),
		fetch: (async (_input, init) => {
			const etag = `"${push}"`;
			const known = new Headers(init?.headers).get("If-None-Match");
			sent.push(known);
			if (known === etag) return new Response(null, { status: 304 });
			const info = {
				id: 1,
				owner: { login: "example" },
				name: "project",
				default_branch: "main",
				clone_url: "https://github.com/example/project.git",
				ssh_url: "git@github.com:example/project.git",
				private: false,
				permissions: { push },
			};
			return Response.json(info, { headers: { etag } });
		}) as typeof fetch,
	};
	const url = "https://github.com/example/project.git";
	const remote = {
		name: "origin",
		configured: { fetch: url, push: null },
		used: () => ({ fetch: url, push: url }),
	};
	const root = mkdtempSync(join(tmpdir(), "quest-live-push-"));
	try {
		execFileSync("git", ["init", "-q", root]);
		const read = async (ttl?: number) =>
			(
				await readUpstream(
					root,
					remote,
					{
						github: () => {
							if (ttl !== undefined) throw new Error("read-only lookup requested a write token");
							return deps;
						},
						reader: async () => new GitHub(deps),
						warn: () => {},
					},
					ttl,
				)
			).github?.push;
		expect(await read()).toBe(true);
		push = false;
		// A lookup that only finds the repository serves unasked; one that says who may push does not.
		expect(await read(METADATA_TTL)).toBe(true);
		expect(sent).toEqual([null]);
		expect(await read()).toBe(false);
		expect(await read()).toBe(false);
		expect(sent).toEqual([null, '"true"', '"false"']);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** A GitHub where `someone/project` forks `example/project`, which keeps the quest tree, each with the given visibility. */
function forkChain(visibility: { fork: boolean | undefined; parent: boolean | undefined }) {
	const requested: string[] = [];
	const info = (repository: { owner: string; repo: string }, extra: object) => ({
		id: repository.owner === "example" ? 1 : 2,
		owner: { login: repository.owner },
		name: repository.repo,
		default_branch: "main",
		clone_url: `https://github.com/${repository.owner}/${repository.repo}.git`,
		ssh_url: `git@github.com:${repository.owner}/${repository.repo}.git`,
		...extra,
	});
	const client = new GitHub({
		token: "test-token",
		quota: "wait",
		now: () => 0,
		sleep: async () => undefined,
		warn: () => undefined,
		fetch: async (input) => {
			const path = new URL(String(input)).pathname;
			requested.push(path);
			if (path === "/repos/someone/project")
				return Response.json(
					info(fork, {
						private: visibility.fork,
						fork: true,
						parent: { owner: { login: "example" }, name: "project", private: visibility.parent },
					}),
				);
			if (path === "/repos/example/project")
				return Response.json(info(upstream, { private: visibility.parent, fork: false }));
			if (path === "/repos/example/project/contents/quest/README.md") return Response.json({});
			return new Response("not found", { status: 404 });
		},
	});
	return { client, requested };
}

test.each([
	{ fork: false, parent: false, to: "example", isolated: false },
	{ fork: true, parent: true, to: "example", isolated: false },
	// A security advisory's temporary fork: private, of a public repository, so never attributed to or probed on it.
	{ fork: true, parent: false, to: "someone", isolated: true },
])(
	"a fork (private: $fork) of a parent (private: $parent) opens its PRs on $to",
	async ({ fork: hidden, parent, to, isolated }) => {
		const { client, requested } = forkChain({ fork: hidden, parent });
		const found = await destination(client, fork, "");
		expect(found).toEqual({
			repository: { owner: to, repo: "project" },
			id: to === "example" ? 1 : 2,
			fixed: false,
			isolated,
		});
		expect(requested.includes("/repos/example/project/contents/quest/README.md")).toBe(!isolated);
	},
);

test.each([
	{ fork: false, parent: false, to: "example", isolated: false },
	{ fork: true, parent: true, to: "example", isolated: false },
	// Fetching the public repository and pushing to its security advisory's fork works on that fork alone.
	{ fork: true, parent: false, to: "someone", isolated: true },
])(
	"a checkout fetching the parent (private: $parent) and pushing to a fork (private: $fork) opens its PRs on $to",
	async ({ fork: hidden, parent, to, isolated }) => {
		const { client } = forkChain({ fork: hidden, parent });
		expect(await destination(client, upstream, "", { pushed: fork })).toEqual({
			repository: { owner: to, repo: "project" },
			id: to === "example" ? 1 : 2,
			fixed: false,
			isolated,
		});
	},
);

test("a repository GitHub names no visibility for, or whose parent's it omits, fails rather than walking", async () => {
	await expect(destination(forkChain({ fork: undefined, parent: false }).client, fork, "")).rejects.toThrow(
		"GitHub names no visibility for /repos/someone/project",
	);
	await expect(destination(forkChain({ fork: true, parent: undefined }).client, fork, "")).rejects.toThrow(
		"GitHub names no visibility for /repos/someone/project's parent",
	);
});

test("held keeps a branch whose PR merged only into another branch, such as a release", async () => {
	const merged = (ref: string, sha: string, into: string, n: number) => ({
		headRefName: ref,
		headRefOid: sha,
		headRepository: { nameWithOwner: "example/project" },
		baseRefName: into,
		state: "MERGED",
		mergeCommit: { oid: "f".repeat(40) },
		url: `https://github.com/example/project/pull/${n}`,
	});
	const { client } = github({
		refs: {},
		open: {},
		closed: {
			"example/project": [
				merged("quest/m0/released", "a".repeat(40), "release", 1),
				{
					...merged("quest/m0/released", "a".repeat(40), "main", 3),
					headRepository: { nameWithOwner: "someone/project" },
				},
				merged("quest/m0/landed", "b".repeat(40), "main", 2),
			],
		},
	});
	const tips = new Map([
		["quest/m0/released", "a".repeat(40)],
		["quest/m0/landed", "b".repeat(40)],
	]);
	const found = await held(client, { upstream: { repository: upstream, tips } }, [
		"quest/m0/released",
		"quest/m0/landed",
	]);
	// The default branch still keeps a quest only a release landed, until a deletion-only PR retires it.
	expect(found.claims.map((claim) => claim.branch)).toEqual(["quest/m0/released"]);
	expect(found.landed).toEqual(new Map([["quest/m0/landed", "b".repeat(40)]]));
});

test("held keeps a quest whose merged release branch GitHub deleted while its retirement PR is open", async () => {
	const retirement = { ...pull(5, "retire/quest/m0/released", "2026-10-21T12:00:00Z"), isDraft: false };
	const backport = pull(4, "quest/m0/released", "2026-10-20T12:00:00Z");
	const read = (open: object[]) =>
		held(
			github({ refs: {}, open: { "example/project": open }, closed: {} }).client,
			{ upstream: { repository: upstream, tips: new Map() } },
			["quest/m0/released", "quest/m0/other"],
		);
	// While the backport is open it holds the claim; once it merged and its branch is gone, the retirement PR does.
	expect((await read([retirement, backport])).claims.map((claim) => [claim.branch, claim.url])).toEqual([
		["quest/m0/released", backport.url],
	]);
	expect((await read([retirement])).claims.map((claim) => [claim.branch, claim.url])).toEqual([
		["quest/m0/released", retirement.url],
	]);
	// Once the retirement PR merges, nothing holds the quest, which the default branch no longer has.
	expect((await read([])).claims).toEqual([]);
});

test("retirement holds every quest branch's PR for quest pr land when the default branch is unknown", () => {
	// Kixel Quest's queue reads the default branch from its own store; without it, no claim's PR lands on its own.
	expect(retirement("quest/m0/fix", "main", null)).toEqual({ kind: "backport", branch: "quest/m0/fix" });
	expect(retirement("retire/quest/m0/fix", "main", null)).toEqual({ kind: "retirement", branch: "quest/m0/fix" });
	expect(retirement("feature", "main", null)).toEqual({ kind: "none" });
});

test("retirement names what a PR's landing needs first, which only quest pr land provides and a web tap or queue pick refuses", () => {
	expect(retirement("quest/m0/fix", "release", "main")).toEqual({ kind: "backport", branch: "quest/m0/fix" });
	expect(retirement("retire/quest/m0/fix", "main", "main")).toEqual({ kind: "retirement", branch: "quest/m0/fix" });
	// A retirement PR aimed elsewhere still waits, so quest pr land can refuse it rather than a tap landing it.
	expect(retirement("retire/quest/m0/fix", "release", "main")).toEqual({
		kind: "retirement",
		branch: "quest/m0/fix",
	});
	expect(retirement("quest/m0/fix", "main", "main")).toEqual({ kind: "none" });
	expect(retirement("feature", "release", "main")).toEqual({ kind: "none" });
	expect(retirement("retire/feature", "main", "main")).toEqual({ kind: "none" });
});
