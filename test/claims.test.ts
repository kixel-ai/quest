import { collaborator } from "./collaborator";
import { expect, test } from "bun:test";
import { destination } from "../packages/cli/src/claims";
import { permission } from "../packages/core/src/github/permission";
import { skipped } from "../packages/cli/src/start";
import { type Claim, type OpenPull, retirement } from "../packages/core/src/core";
import { GitHub, type GitHubDependencies, held } from "../packages/core/src/github";
import { QUEUE_APP, landedComment, landedHeads, landedMarker } from "../packages/core/src/github/claims";
import { QUEUE_CHECK } from "../packages/core/src/github/land";
import type { ObjectValue } from "../packages/core/src/github/client";

const upstream = { owner: "example", repo: "project" };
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
		fetch: async (input) => {
			const url = new URL(String(input));
			requested.push(url.pathname + url.search);
			const [, , owner, repo, ...rest] = url.pathname.split("/");
			const name = `${owner}/${repo}`;
			if (rest.length === 0) return Response.json({ default_branch: "main" });
			if (rest.join("/") === "git/matching-refs/heads/quest/")
				return Response.json(
					Object.entries(world.refs[name] ?? {}).map(([ref, sha]) => ({ ref, object: { sha } })),
				);
			if (rest.join("/") === "pulls") {
				const state = url.searchParams.get("state");
				if (state === "open") return Response.json(world.open[name] ?? []);
				const head = url.searchParams.get("head");
				return Response.json(
					(world.closed[name] ?? []).filter((pull) => (pull as { label: string }).label === head),
				);
			}
			return new Response("not found", { status: 404 });
		},
	};
	return { client: new GitHub(deps), requested };
}

const pull = (n: number, ref: string, created: string) => ({
	number: n,
	head: { ref, repo: { full_name: "someone/project" } },
	base: { ref: "main" },
	draft: true,
	body: null,
	created_at: created,
	updated_at: created,
	html_url: `https://github.com/example/project/pull/${n}`,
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
					label: "example:quest/m0/landed",
					head: { sha: "b".repeat(40) },
					base: { ref: "main" },
					merged_at: "2026-10-20T00:00:00Z",
					merge_commit_sha: "c".repeat(40),
					html_url: "https://github.com/example/project/pull/3",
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

test("held reads no branches the caller already passed", async () => {
	const { client, requested } = github({ refs: {}, open: {}, closed: {} });
	const found = await held(client, { upstream: { repository: upstream, tips: new Map() } }, ["quest/m0/a"]);
	expect(found.claims).toEqual([]);
	expect(requested.some((path) => path.includes("matching-refs"))).toBe(false);
});

test("only a truncated collaborator search without an exact login uses REST", async () => {
	const paths: string[] = [];
	const github = new GitHub({
		token: "token",
		quota: "fail",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (input, init) => {
			const path = new URL(String(input)).pathname;
			paths.push(path);
			if (path !== "/graphql") return Response.json({ permission: "read" });
			const { login } = JSON.parse(String(init?.body)).variables;
			const edges = [{ node: { login: "WRITER" }, permission: "MAINTAIN" }];
			return Response.json({
				data: { repository: { collaborators: { edges, pageInfo: { hasNextPage: login !== "write" } } } },
			});
		},
	});
	expect(await permission(github, upstream, "writer")).toEqual({ kind: "write" });
	expect(await permission(github, upstream, "write")).toEqual({ kind: "no-write", role: "no" });
	expect(await permission(github, upstream, "other")).toEqual({ kind: "no-write", role: "read" });
	expect(paths).toEqual([
		"/graphql",
		"/graphql",
		"/graphql",
		"/repos/example/project/collaborators/other/permission",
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
		fetch: async (input, init) => {
			const url = new URL(String(input));
			requested.push(url.pathname);
			if (url.pathname.endsWith("/git/matching-refs/heads/quest/")) return Response.json([]);
			if (url.pathname === "/graphql") {
				const { login } = JSON.parse(String(init?.body)).variables;
				requested.push(login);
				return collaborator(login, permission[login]);
			}
			if (url.searchParams.get("state") === "open")
				return Response.json(
					["writer", "reader", "reader", "gone", "hidden", null].map((login, n) => ({
						...pull(n + 1, `quest/m0/q${n + 1}`, "2026-10-21T12:00:00Z"),
						user: login === null ? null : { login },
					})),
				);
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
	const queueChecks: number[] = [];
	const client = new GitHub({
		token: "test-token",
		quota: "wait",
		now: () => 0,
		sleep: async () => undefined,
		warn: () => undefined,
		fetch: async (input) => {
			const path = new URL(String(input)).pathname;
			if (path === "/repos/example/project/issues/4/comments") return Response.json(comments);
			if (path === `/repos/example/project/commits/${tested}/check-runs`) {
				const url = new URL(String(input));
				const found = url.searchParams.get("check_name") === QUEUE_CHECK ? queueChecks : [];
				const app = url.searchParams.get("app_id");
				const runs = found.filter((id) => app === null || String(id) === app).map((id) => ({ app: { id } }));
				return Response.json({ total_count: runs.length, check_runs: runs });
			}
			const compared = /\/compare\/(.+)$/.exec(path)?.[1];
			if (compared !== undefined)
				return onBase.has(compared)
					? Response.json({ status: "ahead" })
					: Response.json({ message: "Not Found" }, { status: 404 });
			return new Response("not found", { status: 404 });
		},
	});
	const row = (head: string, merged_at: string | null = null) => ({
		number: 4,
		state: "closed",
		merged_at,
		head: { sha: head },
		base: { ref: "main" },
	});
	const marker = landedComment("main", commit, tested, "https://example");
	const at = "2026-11-30T00:00:00Z";
	const landed = async (pull: ObjectValue) => (await landedHeads(client, upstream, pull)).length > 0;

	// GitHub's own mark needs no comment.
	expect(await landed(row("e".repeat(40), "2026-11-30T00:00:00Z"))).toBe(true);
	expect(await landed(row(tested))).toBe(false);
	// Anyone else's copy of the marker, a writer's included, is not the queue's.
	comments.push(
		{ user: { login: "kixelated" }, body: marker, created_at: at, updated_at: at },
		{ user: { login: "kixel-quest" }, body: marker, created_at: at, updated_at: at },
	);
	expect(await landed(row(tested))).toBe(false);
	// The queue's own comment counts only unedited, and only as its whole landing comment, not a line inside another.
	comments.push(
		{ user: { login: QUEUE_APP }, body: marker, created_at: at, updated_at: "2026-11-30T01:00:00Z" },
		{
			user: { login: QUEUE_APP },
			body: `Removed: check\n${landedMarker(commit, tested)}`,
			created_at: at,
			updated_at: at,
		},
	);
	expect(await landed(row(tested))).toBe(false);
	// Another App's receipt counts once that App's own queue checked the head it names, as a watcher's queue does.
	const watcher = { user: { login: "gate[bot]" }, performed_via_github_app: { id: 9 }, body: marker };
	comments.push({ ...watcher, created_at: at, updated_at: at });
	queueChecks.push(8);
	expect(await landed(row(tested))).toBe(false);
	queueChecks.push(9);
	expect(await landed(row(tested))).toBe(true);
	comments.pop();
	comments.push({ user: { login: QUEUE_APP }, body: marker, created_at: at, updated_at: at });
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
	expect(await landed({ ...row(tested), state: "open" })).toBe(false);
	// The queue moved the branch to the commit that landed, which GitHub then marked merged: the tested head landed too.
	const marked = { ...row(commit, at), merge_commit_sha: commit };
	expect(await landedHeads(client, upstream, marked)).toEqual([tested, commit]);
	// A merge GitHub made itself names no queue's tested head, and reads no comments.
	expect(await landedHeads(client, upstream, { ...marked, merge_commit_sha: "e".repeat(40) })).toEqual([commit]);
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
		label: `example:${ref}`,
		head: { sha },
		base: { ref: into },
		merged_at: "2026-10-20T00:00:00Z",
		merge_commit_sha: "f".repeat(40),
		html_url: `https://github.com/example/project/pull/${n}`,
	});
	const { client } = github({
		refs: {},
		open: {},
		closed: {
			"example/project": [
				merged("quest/m0/released", "a".repeat(40), "release", 1),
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
	const retirement = { ...pull(5, "retire/quest/m0/released", "2026-10-21T12:00:00Z"), draft: false };
	const backport = pull(4, "quest/m0/released", "2026-10-20T12:00:00Z");
	const read = (open: object[]) =>
		held(
			github({ refs: {}, open: { "example/project": open }, closed: {} }).client,
			{ upstream: { repository: upstream, tips: new Map() } },
			["quest/m0/released", "quest/m0/other"],
		);
	// While the backport is open it holds the claim; once it merged and its branch is gone, the retirement PR does.
	expect((await read([retirement, backport])).claims.map((claim) => [claim.branch, claim.url])).toEqual([
		["quest/m0/released", backport.html_url],
	]);
	expect((await read([retirement])).claims.map((claim) => [claim.branch, claim.url])).toEqual([
		["quest/m0/released", retirement.html_url],
	]);
	// Once the retirement PR merges, nothing holds the quest, which the default branch no longer has.
	expect((await read([])).claims).toEqual([]);
});

test("retirement holds every quest branch's PR for quest merge when the default branch is unknown", () => {
	// Kixel Quest's queue reads the default branch from its own store; without it, no claim's PR lands on its own.
	expect(retirement("quest/m0/fix", "main", null)).toEqual({ kind: "backport", branch: "quest/m0/fix" });
	expect(retirement("retire/quest/m0/fix", "main", null)).toEqual({ kind: "retirement", branch: "quest/m0/fix" });
	expect(retirement("feature", "main", null)).toEqual({ kind: "none" });
});

test("retirement names what a PR's landing needs first, which only quest merge provides and a web tap or queue pick refuses", () => {
	expect(retirement("quest/m0/fix", "release", "main")).toEqual({ kind: "backport", branch: "quest/m0/fix" });
	expect(retirement("retire/quest/m0/fix", "main", "main")).toEqual({ kind: "retirement", branch: "quest/m0/fix" });
	// A retirement PR aimed elsewhere still waits, so quest merge can refuse it rather than a tap landing it.
	expect(retirement("retire/quest/m0/fix", "release", "main")).toEqual({
		kind: "retirement",
		branch: "quest/m0/fix",
	});
	expect(retirement("quest/m0/fix", "main", "main")).toEqual({ kind: "none" });
	expect(retirement("feature", "release", "main")).toEqual({ kind: "none" });
	expect(retirement("retire/feature", "main", "main")).toEqual({ kind: "none" });
});
