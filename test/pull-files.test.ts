import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { type PullFiles, forgeJson, parseForgeAnswer, parseForgeRequest } from "../packages/core/src/core";
import { discoveryEnv } from "../packages/cli/src/git";
import { type Output, main } from "../packages/cli/src/main";
import type { GitHub } from "../packages/core/src/github/client";
import { openPullFiles } from "../packages/core/src/github/files";
import { configure, initRepository, tempDir } from "./fixture";
import { KIXEL, REPOSITORY } from "./kixel-fakes";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

beforeEach(() => {
	stubEnv("GH_TOKEN", "");
	stubEnv("GITHUB_TOKEN", "");
});
afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = { stdout: (text) => void (stdout += text), stderr: (text) => void (stderr += text) };
	const code = await main(args, out);
	return { code, stdout, stderr };
}

/** A checkout whose origin is `url`, copied from a template rather than spawning git, whose start-up dominates on Windows. */
function checkout(url: string): string {
	const work = initRepository();
	configure(work, { "remote.origin.url": url });
	return work;
}

// Every git process is slow to start on Windows, so each case runs `quest pr list` once, and this builds the checkout
// template and caches discoveryEnv's `git rev-parse --local-env-vars` outside any case's timeout.
beforeAll(() => {
	discoveryEnv();
	initRepository();
});

describe("quest pr list off GitHub", () => {
	test("outside a checkout fails", async () => {
		expect((await cli("--root", tempDir(), "pr", "list")).code).toBe(1);
	});

	test.each(["https://example.com/example/project.git", `${KIXEL}/example/project.git`])(
		"with an origin on another forge, Kixel Quest's included, fails: %s",
		async (url) => {
			expect(await cli("--root", checkout(url), "pr", "list")).toEqual({
				code: 2,
				stdout: "",
				stderr: "quest: origin does not name a github.com repository\n",
			});
		},
	);
});

describe("quest pr list in a fork on GitHub", () => {
	const json = (body: unknown) =>
		new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	const info = (full: string, extra: object = {}) => {
		const [owner, repo] = full.split("/");
		return {
			id: 1 + [...full].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1_000_000_007, 7),
			owner: { login: owner },
			name: repo,
			default_branch: "main",
			clone_url: `https://github.com/${full}.git`,
			ssh_url: `git@github.com:${full}.git`,
			private: false,
			fork: false,
			...extra,
		};
	};

	/** A fork of a parent that keeps quests with PR #7 open, on GitHub read with the person's own token; returns what GitHub was asked. */
	function fork(): { work: string; asked: string[] } {
		stubEnv("GH_TOKEN", "token");
		stubEnv("XDG_CACHE_HOME", tempDir());
		const asked: string[] = [];
		stubGlobal("fetch", async (input: URL | string, init?: RequestInit & { body?: string }) => {
			const url = new URL(input);
			asked.push(url.pathname);
			if (url.pathname === "/repos/me/project")
				return json(info("me/project", { fork: true, parent: info("example/project") }));
			if (url.pathname === "/repos/example/project") return json(info("example/project"));
			if (url.pathname === "/repos/example/project/contents/quest/README.md") return json({});
			if (url.pathname === "/graphql") {
				const { variables } = JSON.parse(init!.body!) as { variables: { owner: string; repo: string } };
				asked.push(`graphql ${variables.owner}/${variables.repo}`);
				const nodes =
					variables.owner === "example"
						? [
								{
									number: 7,
									url: "https://github.com/example/project/pull/7",
									isDraft: false,
									baseRefName: "main",
									headRefName: "quest/m0/a",
									headRefOid: "h".repeat(40),
									updatedAt: "2026-12-01T00:00:00Z",
									mergeable: "MERGEABLE",
									body: "",
									author: { login: "agent" },
									labels: { nodes: [] },
									timelineItems: { nodes: [] },
									autoMergeRequest: null,
									mergeQueueEntry: null,
									commits: { nodes: [] },
									files: {
										pageInfo: { hasNextPage: false },
										nodes: [{ path: "quest/m0/a.md", changeType: "ADDED" }],
									},
								},
							]
						: [];
				return json({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } } });
			}
			throw new Error(`unexpected request ${url.pathname}`);
		});
		return { work: checkout("https://github.com/me/project.git"), asked };
	}

	test("lists the parent's PRs, not the fork's, while the parent keeps quests", async () => {
		const { work, asked } = fork();
		expect(await cli("--root", work, "pr", "list")).toEqual({
			code: 0,
			stdout: "file https://github.com/example/project/pull/7 quest/m0/a.md\n",
			stderr: "",
		});
		expect(asked).toContain("graphql example/project");
		expect(asked).not.toContain("graphql me/project");
	});

	test("lists the parent's PRs with their triage state as JSON", async () => {
		const { work, asked } = fork();
		const listed = await cli("--root", work, "pr", "list", "--json");
		// The exit status and stderr explain a failure that would otherwise surface as a JSON parse error.
		expect(listed).toMatchObject({ code: 0, stderr: "" });
		expect(asked).not.toContain("graphql me/project");
		expect(JSON.parse(listed.stdout)).toEqual([
			{
				number: 7,
				url: "https://github.com/example/project/pull/7",
				draft: false,
				base: "main",
				headRef: "quest/m0/a",
				headSha: "h".repeat(40),
				author: "agent",
				updatedAt: "2026-12-01T00:00:00Z",
				mergeable: "mergeable",
				handedBack: false,
				afkUnsure: 0,
				hold: null,
				holdTakenAt: null,
				autoMerge: false,
				inMergeQueue: false,
				reviewStatus: null,
				files: ["quest/m0/a.md"],
			},
		]);
	});
});

describe("the files wire", () => {
	const pulls: PullFiles[] = [
		{
			number: 3,
			url: "u",
			draft: true,
			base: "main",
			headRef: "quest/m0/a",
			headSha: "a".repeat(40),
			author: null,
			updatedAt: "2026-12-01T00:00:00Z",
			mergeable: "unknown",
			handedBack: true,
			afkUnsure: 1,
			hold: "quest:active",
			holdTakenAt: null,
			autoMerge: false,
			inMergeQueue: true,
			reviewStatus: { state: "pending", description: null },
			files: ["a", "b/c"],
		},
	];

	test("reads an older Kixel Quest's answer without triage state as unknown", () => {
		expect(parseForgeAnswer("files", { value: [{ number: 3, url: "u", files: ["a"] }], asOf: null }).value).toEqual(
			[{ number: 3, url: "u", files: ["a"] }],
		);
		expect(() => parseForgeAnswer("files", { value: [{ ...pulls[0], hold: 1 }], asOf: null })).toThrow(
			"answer.value[0].hold",
		);
		// A Kixel Quest predating `afkUnsure` sends the rest of the triage state without it.
		const { afkUnsure: _, ...older } = pulls[0]!;
		expect(parseForgeAnswer("files", { value: [older], asOf: null }).value).toEqual([older]);
		expect(() => parseForgeAnswer("files", { value: [{ ...pulls[0], afkUnsure: -1 }], asOf: null })).toThrow(
			"answer.value[0].afkUnsure",
		);
	});

	test("round-trips, and refuses what Kixel Quest would", () => {
		expect(parseForgeRequest("files", JSON.parse(forgeJson({ repository: REPOSITORY })))).toEqual({
			repository: REPOSITORY,
		});
		expect(parseForgeAnswer("files", JSON.parse(forgeJson({ value: pulls, asOf: null }))).value).toEqual(pulls);
		expect(() => parseForgeAnswer("files", { value: [{ ...pulls[0], files: [""] }], asOf: null })).toThrow(
			"answer.value[0].files[0]",
		);
		expect(() => parseForgeRequest("files", { repository: REPOSITORY, state: "open" })).toThrow("no such field");
	});
});

describe("GitHub's files", () => {
	const HEAD = "a".repeat(40);
	const BASE = "b".repeat(40);
	const MERGE = "c".repeat(40);
	const node = (number: number, files: [string, string][], more = false, extra: object = {}) => ({
		number,
		url: `https://github.com/acme/proj/pull/${number}`,
		isDraft: false,
		baseRefName: "main",
		headRefName: `quest/m0/${number}`,
		baseRefOid: BASE,
		headRefOid: HEAD,
		updatedAt: "2026-12-01T00:00:00Z",
		mergeable: "MERGEABLE",
		body: "",
		author: { login: "agent" },
		labels: { nodes: [] },
		timelineItems: { nodes: [] },
		autoMergeRequest: null,
		mergeQueueEntry: null,
		commits: { nodes: [{ commit: { oid: HEAD, status: null } }] },
		files: {
			pageInfo: { hasNextPage: more },
			nodes: files.map(([path, changeType]) => ({ path, changeType })),
		},
		...extra,
	});
	/** What `openPullFiles` makes of `node(number, ...)` with no extras, beside its files. */
	const plain = (number: number) => ({
		number,
		url: `https://github.com/acme/proj/pull/${number}`,
		draft: false,
		base: "main",
		headRef: `quest/m0/${number}`,
		headSha: HEAD,
		author: "agent",
		updatedAt: "2026-12-01T00:00:00Z",
		mergeable: "mergeable",
		handedBack: false,
		afkUnsure: 0,
		hold: null,
		holdTakenAt: null,
		autoMerge: false,
		inMergeQueue: false,
		reviewStatus: null,
	});
	const one = (...nodes: object[]) =>
		({
			graphql: async () => ({ repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } }),
		}) as unknown as GitHub;

	test("lists every open PR's paths by number, past GraphQL's 100 files through REST, and across pages", async () => {
		const requests: string[] = [];
		const github = {
			graphql: async (_query: string, variables: { after: string | null; number?: number }) => {
				if (variables.number !== undefined) {
					requests.push(`verify ${variables.number}`);
					return { repository: { pullRequest: node(2, []) } };
				}
				requests.push(`graphql ${variables.after}`);
				const first = variables.after === null;
				return {
					repository: {
						pullRequests: {
							pageInfo: { hasNextPage: first, endCursor: first ? "next" : null },
							nodes: first
								? [node(9, [["src/z.ts", "MODIFIED"]]), node(2, [["quest/m0/a.md", "ADDED"]], true)]
								: [node(5, [["README.md", "DELETED"]])],
						},
					},
				};
			},
			all: async (path: string) => {
				requests.push(path);
				return [
					{ filename: "quest/m0/a.md", status: "added" },
					{ filename: "src/renamed.ts", status: "renamed" },
				];
			},
		} as unknown as GitHub;

		expect(await openPullFiles(github, { owner: "acme", repo: "proj" })).toEqual([
			{ ...plain(2), files: ["quest/m0/a.md", "src/renamed.ts"] },
			{ ...plain(5), files: ["README.md"] },
			{ ...plain(9), files: ["src/z.ts"] },
		]);
		expect(requests).toEqual([
			"graphql null",
			"/repos/acme/proj/pulls/2/files?per_page=100",
			"verify 2",
			"graphql next",
		]);
	});

	test("reads each PR's triage state from the same sweep", async () => {
		const labeled = (name: string, createdAt: string) => ({ createdAt, label: { name } });
		const status = (oid: string, state: string, description: string | null) => ({
			nodes: [{ commit: { oid, status: { context: { state, description } } } }],
		});
		const pulls = await openPullFiles(
			one(
				// Ready, reviewed, and queued natively.
				node(1, [], false, {
					commits: status(HEAD, "SUCCESS", "quest review passed"),
					mergeQueueEntry: { id: "MQE_1" },
				}),
				// A draft handed back to the maintainer, by a deleted account.
				node(2, [], false, { isDraft: true, body: "## Waiting\n\n- Maintainer: pick one\n", author: null }),
				// A draft nobody handed back, conflicting.
				node(3, [], false, { isDraft: true, mergeable: "CONFLICTING" }),
				// Held: the latest addition of the label counts, not another label's or an earlier one.
				node(4, [], false, {
					labels: { nodes: [{ name: "quest:active" }, { name: "bug" }] },
					timelineItems: {
						nodes: [
							labeled("quest:active", "2026-11-01T00:00:00Z"),
							labeled("quest:active", "2026-11-02T00:00:00Z"),
							labeled("bug", "2026-11-03T00:00:00Z"),
						],
					},
					autoMergeRequest: { enabledAt: "2026-11-04T00:00:00Z" },
				}),
				// Held, but the label's event is past the window read, so its age is unknown rather than its last edit.
				node(5, [], false, { labels: { nodes: [{ name: "quest:active" }] } }),
				// Only an unheld label's event: no hold, so no time.
				node(6, [], false, { timelineItems: { nodes: [labeled("quest:active", "2026-11-01T00:00:00Z")] } }),
				// A failing review, and one on an older commit that says nothing about the head.
				node(7, [], false, { commits: status(HEAD, "FAILURE", null) }),
				node(8, [], false, { commits: status("o".repeat(40), "SUCCESS", "quest review passed") }),
				// Unsettled AFK decisions, one settled, and one an example in a fence.
				node(9, [], false, {
					body: "## Decisions\n\n- AFK (unsure): kept it\n- Maintainer: split it\n- AFK (unsure): cut it\n\n```\n- AFK (unsure): example\n```\n",
				}),
			),
			{ owner: "acme", repo: "proj" },
		);
		const triage = ({ number, url: _, files: __, ...rest }: PullFiles) => [number, rest];
		const base = (number: number) => {
			const { number: _, url: __, ...rest } = plain(number);
			return rest;
		};
		expect(pulls.map(triage)).toEqual([
			[
				1,
				{
					...base(1),
					inMergeQueue: true,
					reviewStatus: { state: "success", description: "quest review passed" },
				},
			],
			[2, { ...base(2), draft: true, author: null, handedBack: true }],
			[3, { ...base(3), draft: true, mergeable: "conflicting" }],
			[4, { ...base(4), hold: "quest:active", holdTakenAt: "2026-11-02T00:00:00Z", autoMerge: true }],
			[5, { ...base(5), hold: "quest:active", holdTakenAt: null }],
			[6, base(6)],
			[7, { ...base(7), reviewStatus: { state: "failure", description: null } }],
			[8, base(8)],
			[9, { ...base(9), afkUnsure: 2 }],
		]);
		// No PR body travels in the answer.
		expect(JSON.stringify(pulls)).not.toContain("Maintainer: pick one");
	});

	const repo = { owner: "acme", repo: "proj" };
	const entry = (path: string, sha = path, mode = "100644") => ({
		path,
		sha,
		mode,
		type: mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob",
	});
	const dir = (path: string, sha = path) => entry(path, sha, "040000");
	const tree = (...entries: ReturnType<typeof entry>[]) => ({
		truncated: false,
		tree: entries,
	});
	const cut = { truncated: true, tree: [entry("discard")] };
	function listing(trees: Record<string, unknown>, live: object = {}, count = 3000, merge: string | null = MERGE) {
		const routes: Record<string, unknown> = {
			[`compare/${BASE}...${HEAD}?per_page=1`]: {
				merge_base_commit: merge && { sha: merge },
				behind_by: 1,
			},
			[`compare/${MERGE}...${BASE}?per_page=1`]: { ahead_by: 1 },
			[`compare/${HEAD}...${BASE}?per_page=1`]: { ahead_by: 1 },
			[`git/commits/${MERGE}`]: { tree: { sha: "before" }, parents: [] },
			[`git/commits/${HEAD}`]: { tree: { sha: "after" }, parents: [] },
		};
		const github = {
			graphql: async (query: string, variables: { number?: number }) => {
				expect(query).toContain("baseRefOid");
				if (variables.number === 4)
					return { repository: { pullRequest: node(4, [["fresh", "ADDED"]], false, live) } };
				return one(node(9, [["small", "ADDED"]]), node(4, [], true)).graphql(query, variables);
			},
			all: async () => Array.from({ length: count }, (_, i) => ({ filename: `rest${i}` })),
			request: async (path: string) => {
				const route = path.slice("/repos/acme/proj/".length);
				const body = route.startsWith("git/trees/")
					? (trees[route.slice(10)] ?? (route.endsWith("?recursive=1") ? cut : undefined))
					: routes[route];
				if (!body) throw new Error(`unexpected request ${route}`);
				return Response.json(body);
			},
		} as unknown as GitHub;
		return openPullFiles(github, repo);
	}

	test.each([3000, 3001])("lists all %i paths alongside a small PR", async (count) => {
		const files = Array.from({ length: count }, (_, i) => `f${i}`);
		expect(
			await listing({
				before: tree(),
				after: tree(...files.map((path) => entry(path))),
			}),
		).toEqual([
			{ ...plain(4), files },
			{ ...plain(9), files: ["small"] },
		]);
	});

	test("prunes identical trees and expands both sides of replacements and renames", async () => {
		const common = [dir("skip"), entry("same")];
		const pulls = await listing({
			before: tree(
				...common,
				entry("old", "move"),
				entry("edit"),
				entry("mode"),
				entry("sub", "v1", "160000"),
				dir("wasDir"),
				entry("wasFile"),
				dir("both", "left"),
			),
			after: tree(
				...common,
				entry("new", "move"),
				entry("edit", "changed"),
				entry("mode", "mode", "100755"),
				entry("sub", "v2", "160000"),
				entry("wasDir"),
				dir("wasFile"),
				dir("both", "right"),
			),
			left: tree(entry("gone")),
			right: tree(entry("added")),
			"wasDir?recursive=1": tree(dir("deep"), entry("deep/ x\\y\n")),
			"wasFile?recursive=1": cut,
			wasFile: tree(dir("child")),
			"child?recursive=1": tree(entry("leaf")),
		});
		expect(pulls[0]!.files.sort()).toEqual(
			[
				"old",
				"new",
				"edit",
				"mode",
				"sub",
				"wasDir",
				"wasDir/deep/ x\\y\n",
				"wasFile",
				"wasFile/child/leaf",
				"both/gone",
				"both/added",
			].sort(),
		);
	});

	test("compares broad edits in two complete recursive listings", async () => {
		const files = Array.from({ length: 3600 }, (_, i) => `dir${i % 600}/f${i}`);
		const pulls = await listing({
			"before?recursive=1": tree(...files.map((path) => entry(path, "old"))),
			"after?recursive=1": tree(...files.map((path) => entry(path, "new"))),
		});
		expect(pulls[0]!.files).toEqual(files);
	});
	test("an already merged head needs no trees", async () => {
		expect((await listing({}, {}, 3000, HEAD))[0]!.files).toEqual([]);
	});
	test.each([101, 3000])("refreshes the full PR when either ref moves while reading %i rows", async (count) => {
		for (const change of [{ headRefOid: "other" }, { baseRefOid: "other" }])
			expect((await listing({ before: tree(), after: tree() }, change, count))[0]).toEqual({
				...plain(4),
				headSha: change.headRefOid ?? HEAD,
				files: ["fresh"],
			});
	});
	test("rejects continued drift after a retry", async () => {
		let revision = 0;
		const github = {
			graphql: async (query: string, variables: { number?: number }) =>
				variables.number === 4
					? { repository: { pullRequest: node(4, [], true, { baseRefOid: String(++revision) }) } }
					: one(node(4, [], true)).graphql(query, variables),
			all: async () => [{ filename: "stale" }],
		} as unknown as GitHub;
		await expect(openPullFiles(github, repo)).rejects.toThrow("PR #4 changed");
		expect(revision).toBe(2);
	});
	test("rejects an unknown merge base, incomplete trees and excessive depth", async () => {
		await expect(listing({}, {}, 3000, null)).rejects.toThrow("merge base");
		await expect(
			listing({
				before: tree(dir("gone")),
				after: tree(),
				"gone?recursive=1": cut,
				gone: cut,
			}),
		).rejects.toThrow("only part");
		await expect(
			listing({
				before: tree(),
				after: tree(dir("deep")),
				"deep?recursive=1": cut,
				deep: tree(dir("deep")),
			}),
		).rejects.toThrow("depth");
	});

	test("a repository the token cannot read fails", async () => {
		const github = { graphql: async () => ({ repository: null }) } as unknown as GitHub;
		await expect(openPullFiles(github, { owner: "acme", repo: "proj" })).rejects.toThrow(
			"cannot read acme/proj; check the repository and token",
		);
	});
});
