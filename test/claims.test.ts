import { expect, test } from "bun:test";
import { skipped } from "../packages/cli/src/start";
import type { Claim, OpenPull } from "../packages/core/src/core";
import { GitHub, type GitHubDependencies, held } from "../packages/core/src/github";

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
			const asked = /\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
			if (asked) {
				const found = permission[asked[1]!]!;
				return typeof found === "number"
					? Response.json({ message: "no" }, { status: found })
					: Response.json({ permission: found });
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
	expect(requested.filter((path) => path.endsWith("/collaborators/reader/permission"))).toHaveLength(1);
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
