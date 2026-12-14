// `quest pr list`: each open PR's changed paths, read through a fake Kixel Quest, from GitHub's GraphQL and REST
// answers, and the wire they travel in.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { type PullFiles, forgeJson, parseForgeAnswer, parseForgeRequest } from "../packages/core/src/core";
import { discoveryEnv } from "../packages/cli/src/git";
import { type Output, main } from "../packages/cli/src/main";
import type { GitHub } from "../packages/core/src/github/client";
import { openPullFiles } from "../packages/core/src/github/files";
import { configure, initRepository, tempDir } from "./fixture";
import { FakeKixelQuest, KIXEL, REPOSITORY, kixelEnv } from "./kixel-fakes";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

let kixel: FakeKixelQuest;
beforeEach(() => {
	kixel = new FakeKixelQuest();
	for (const [name, value] of Object.entries(kixelEnv())) stubEnv(name, value);
	stubEnv("GH_TOKEN", "");
	stubEnv("GITHUB_TOKEN", "");
	stubGlobal("fetch", kixel.fetch);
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
		expect(kixel.requests).toEqual([]);
	});

	test.each(["https://example.com/example/project.git", `${KIXEL}/example/project.git`])(
		"with an origin on another forge, Kixel Quest's included, fails: %s",
		async (url) => {
			expect(await cli("--root", checkout(url), "pr", "list")).toEqual({
				code: 2,
				stdout: "",
				stderr: "quest: origin does not name a github.com repository\n",
			});
			expect(kixel.requests).toEqual([]);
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
			// Kixel Quest does not serve this repository, so the person's own token reads it.
			if (url.origin === KIXEL) return kixel.fetch(input, init);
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
		expect(kixel.requests).toEqual(["GET /forge"]);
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

	test("reads files through the Kixel Quest serving the upstream, never GitHub's lists or a minted token", async () => {
		stubEnv("GH_TOKEN", "token");
		kixel.served = ["example/project"];
		const pull = kixel.add({ branch: "quest/m0/a", files: ["quest/m0/a.md"] });
		const asked: string[] = [];
		stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
			const url = new URL(input);
			if (url.origin === KIXEL) return kixel.fetch(input, init);
			asked.push(url.pathname);
			if (url.pathname === "/repos/example/project") return json(info("example/project"));
			if (url.pathname === "/repos/example/project/contents/quest/README.md") return json({});
			throw new Error(`unexpected request ${url.pathname}`);
		});
		const work = checkout("https://github.com/example/project.git");

		expect(await cli("--root", work, "pr", "list")).toEqual({
			code: 0,
			stdout: `file ${kixel.url(pull.number)} quest/m0/a.md\n`,
			stderr: "",
		});
		expect(kixel.requests).toEqual(["GET /forge", "POST /forge/files"]);
		expect(asked).toEqual(["/repos/example/project"]);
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
	const HEAD = "h".repeat(40);
	const node = (number: number, files: [string, string][], more = false, extra: object = {}) => ({
		number,
		url: `https://github.com/acme/proj/pull/${number}`,
		isDraft: false,
		baseRefName: "main",
		headRefName: `quest/m0/${number}`,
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
			graphql: async (_query: string, variables: { after: string | null }) => {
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
		expect(requests).toEqual(["graphql null", "/repos/acme/proj/pulls/2/files?per_page=100", "graphql next"]);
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

	test("a PR GitHub's REST cap may have cut fails", async () => {
		const github = {
			...one(node(4, [["a", "ADDED"]], true)),
			all: async () => Array.from({ length: 3000 }, (_, i) => ({ filename: `f${i}`, status: "added" })),
		} as unknown as GitHub;
		await expect(openPullFiles(github, { owner: "acme", repo: "proj" })).rejects.toThrow(
			"PR #4 changes at least 3000 files, more than GitHub lists",
		);
	});

	test("a repository the token cannot read fails", async () => {
		const github = { graphql: async () => ({ repository: null }) } as unknown as GitHub;
		await expect(openPullFiles(github, { owner: "acme", repo: "proj" })).rejects.toThrow(
			"cannot read acme/proj; check the repository and token",
		);
	});
});
