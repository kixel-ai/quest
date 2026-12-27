import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ObjectValue } from "@kixel-ai/quest-github/client";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { cli, clone, FakeGitHub, git, land, ONE, UPSTREAM, upstream } from "./claim-fakes";
import { tempDir } from "./fixture";

afterEach(() => {
	unstubAllGlobals();
	unstubAllEnvs();
});

const repo = "https://github.com/example/project";
const issue = (number: number) => ({
	number,
	url: `${repo}/issues/${number}`,
	author: "reporter",
});
const row = (number: number) => ({
	number,
	html_url: issue(number).url,
	user: { login: "reporter" },
	labels: [],
	body: "Untrusted body",
});
const ref = (number: number, nameWithOwner = "Example/Project") => ({ number, repository: { nameWithOwner } });
const pull = (number: number, body = "", login = "writer") => ({
	number,
	url: `${repo}/pull/${number}`,
	body,
	headRefName: "fix/issue",
	changedFiles: 0,
	isDraft: true,
	author: { login, __typename: "User" },
	authorAssociation: "MEMBER",
	closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] as ReturnType<typeof ref>[] },
});
const quest = (n: number) =>
	`# [S] Plan\n\n## Goal\n\nWork.\n\n## Closes\n\n- [#${n}](${issue(n).url})\n\n## Related\n\n- [#9](${issue(9).url})\n`;

/** The real command against a bare default branch and paginated GitHub reads. The CLI fixture checks JSON against quest schema. */
function inbox(issues: ObjectValue[], pulls: ObjectValue[] = []) {
	const root = clone(UPSTREAM, { [UPSTREAM]: upstream() });
	const forge = new FakeGitHub();
	const pages = [pulls];
	const requests: string[] = [];
	const queries: { query: string; variables: { after: string | null } }[] = [];
	const files = new Map<string, ObjectValue[]>();
	const blobs = new Map<string, string>();
	const more: ObjectValue[] = [];
	stubEnv("GH_TOKEN", "token");
	stubEnv("XDG_CACHE_HOME", tempDir());
	stubGlobal("fetch", (async (input, init) => {
		const url = new URL(String(input));
		if (url.pathname === "/graphql") {
			const call = JSON.parse(String(init?.body));
			queries.push(call);
			const index = Number(call.variables.after ?? 0);
			const pageInfo = { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) };
			return Response.json({ data: { repository: { pullRequests: { nodes: pages[index], pageInfo } } } });
		}
		const path = url.pathname.replace(/^\/repos\/example\/project/, "");
		requests.push(`${init?.method ?? "GET"} ${path}`);
		if (path === "") return Response.json(forge.repos.get("example/project"));
		if (path === "/issues") {
			if (url.searchParams.get("page")) return Response.json(more);
			const headers = new Headers({ etag: '"issues"' });
			if (more.length) headers.set("link", `<${url.href}&page=2>; rel="next"`);
			if (new Headers(init?.headers).get("if-none-match") === '"issues"') return new Response(null, { status: 304 });
			return Response.json(issues, { headers });
		}
		if (path.startsWith("/collaborators/"))
			return Response.json({ permission: path.includes("/writer/") ? "write" : "read" });
		if (files.has(path)) return Response.json(files.get(path));
		if (blobs.has(path)) return new Response(blobs.get(path));
		return Response.json({ message: "unexpected request" }, { status: 400 });
	}) as typeof fetch);
	const run = (...args: string[]) => cli("--root", root, "issues", ...args);
	const json = async () => {
		const result = await run("--json");
		expect(result.stderr).toBe("");
		expect(result.code).toBe(0);
		return JSON.parse(result.stdout);
	};
	return { root, run, json, requests, queries, pages, files, blobs, more };
}

test("issues lists only open issues without the quest label, in order across REST pages", async () => {
	const f = inbox([
		{ ...row(5), labels: [{ name: "bug" }] },
		{ ...row(4), labels: [{ name: "Quest" }] },
		{ ...row(3), pull_request: {} },
	]);
	f.more.push(row(2));
	git(f.root, "remote", "rename", "origin", "other");
	const result = await f.run("--remote", "other", "--json");
	expect(result.code).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({ untriaged: [issue(2), issue(5)], ownedInBase: [], coveredByPr: [] });
	expect(f.requests).toEqual(["GET ", "GET /issues", "GET /issues"]);
});

test("draft coverage uses GitHub links, closing keywords, and complete changed planning quests", async () => {
	const linked = pull(10, "Closes #2, Fixes #3, Resolves #4");
	linked.closingIssuesReferences.nodes.push(ref(1), ref(2));
	const f = inbox([1, 2, 3, 4, 5, 6, 9].map(row), [
		linked,
		{ ...pull(11), headRefName: "quest-import/one", changedFiles: 3 },
		{ ...pull(12), headRefName: "quest-plan/two", changedFiles: 1 },
	]);
	f.files.set("/pulls/11/files", [
		{ filename: "quest/one.md", status: "added", sha: "one" },
		{ filename: "quest/old.md", status: "removed" },
		{ filename: "docs/example.md", status: "modified" },
	]);
	f.files.set("/pulls/12/files", [{ filename: "quest/two.md", status: "modified", sha: "two", patch: "+- [#6][ref]" }]);
	f.blobs.set("/git/blobs/one", quest(5));
	f.blobs.set("/git/blobs/two", quest(6));
	const found = await f.json();
	expect(found.untriaged).toEqual([issue(9)]);
	expect(found.coveredByPr).toEqual(
		[1, 2, 3, 4, 5, 6].map((n) => ({
			...issue(n),
			coveringPrs: [pull(n < 5 ? 10 : n + 6).url],
		})),
	);
	expect((await f.run()).stdout).toBe(`untriaged\t${issue(9).url}\ncoveredByPr\t6\n`);
	expect((await f.run("--include-covered")).stdout).toContain(`coveredByPr\t${issue(5).url}\t${pull(11).url}\n`);
});

test("partial mentions, foreign issues, code, and a read-only member's body and plan cannot hide issues", async () => {
	const writer = pull(10, "Part of #1. Fixes other/repo#2. `Closes #3`");
	writer.closingIssuesReferences.nodes.push(ref(4, "other/repo"));
	const reader = { ...pull(11, "Fixes #5", "reader"), headRefName: "quest-plan/skip" };
	reader.closingIssuesReferences.nodes.push(ref(6));
	const f = inbox([1, 2, 3, 4, 5, 6].map(row), [writer, reader]);
	expect(await f.json()).toEqual({
		untriaged: [1, 2, 3, 4, 5].map(issue),
		ownedInBase: [],
		coveredByPr: [{ ...issue(6), coveringPrs: [reader.url] }],
	});
});

test("the default branch owns an issue once, retaining every covering PR even when the checkout disagrees", async () => {
	const f = inbox([row(8), row(9)], [pull(12, "Closes #8"), pull(11, "Fixes #8")]);
	land(f.root, { [ONE]: quest(8) });
	writeFileSync(join(f.root, ONE), quest(9));
	expect(await f.json()).toEqual({
		untriaged: [issue(9)],
		coveredByPr: [],
		ownedInBase: [{ ...issue(8), quest: ONE, coveringPrs: [pull(11).url, pull(12).url] }],
	});
	expect((await f.run()).stdout).toContain(`ownedInBase\t${issue(8).url}\t${ONE}\t${pull(11).url}\t${pull(12).url}\n`);
});

test("closing the last PR unmerged returns its issue to triage with unchanged REST data", async () => {
	const f = inbox([row(1)], [pull(10, "Closes #1")]);
	expect((await f.json()).untriaged).toEqual([]);
	f.pages[0] = [];
	expect((await f.json()).untriaged).toEqual([issue(1)]);
});

test("one open PR query per cursor and one permission lookup per author", async () => {
	const f = inbox([row(1)], [pull(10, "Closes #1"), pull(11, "Closes #1")]);
	f.pages.push([pull(12, "Closes #1")]);
	expect((await f.json()).coveredByPr[0].coveringPrs).toEqual([10, 11, 12].map((n) => pull(n).url));
	expect(f.queries.map(({ variables }) => variables.after)).toEqual([null, "1"]);
	expect(new Set(f.queries.map(({ query }) => query)).size).toBe(1);
	expect(f.queries[0]!.query).toMatch(/pullRequests\(states: OPEN,.*after: \$after\)/);
	expect(f.queries[0]!.query).toContain("closingIssuesReferences");
	expect(f.requests.filter((path) => path.includes("/collaborators/"))).toHaveLength(1);
});

test("truncated closing references warn and leave unlisted issues in triage", async () => {
	const truncated = pull(10);
	truncated.closingIssuesReferences.pageInfo.hasNextPage = true;
	const f = inbox([row(1)], [truncated]);
	expect((await f.run()).stdout).toBe(`untriaged\t${issue(1).url}\ncoveredByPr\t0\n`);
});
