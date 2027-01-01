import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { PullFiles } from "@kixel-ai/quest-core/forge";
import type { HeldPull, HoldEnds } from "@kixel-ai/quest-core/hold";
import { namedPullRequests, pullsBetween } from "@kixel-ai/quest-github/claims";
import type { GitHub } from "@kixel-ai/quest-github/client";
import { fileTexts, namedPullFiles, openPullFiles, openPullFilesAndPulls } from "@kixel-ai/quest-github/files";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { discoveryEnv } from "../src/sys/git";
import { closeSqliteCaches } from "../src/sys/sqlite-caches";
import { configure, describedOutput, initRepository, onTestEnd, tempDir } from "./fixture";
import { KIXEL } from "./kixel-fakes";

beforeEach(() => {
	stubEnv("GH_TOKEN", "");
	stubEnv("GITHUB_TOKEN", "");
	onTestEnd(async () => closeSqliteCaches());
});

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	};
	const code = await main(args, out);
	await describedOutput(args, stdout);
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
									title: "Work",
									url: "https://github.com/example/project/pull/7",
									isDraft: false,
									baseRefName: "main",
									headRefName: "quest/m0/a",
									headRefOid: "h".repeat(40),
									createdAt: "2026-11-01T00:00:00Z",
									updatedAt: "2026-12-01T00:00:00Z",
									work: { nodes: [] },
									baseRef: null,
									mergeable: "MERGEABLE",
									body: "",
									author: { login: "agent" },
									baseRepository: { databaseId: 1 },
									labels: { nodes: [] },
									timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
									autoMergeRequest: null,
									mergeQueueEntry: null,
									commits: {
										nodes: [
											{
												commit: {
													oid: "h".repeat(40),
													committedDate: "2026-11-01T00:00:00Z",
													status: null,
													statusCheckRollup: null,
												},
											},
										],
									},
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
				idleSince: "2026-11-01T00:00:00Z",
				idleReason: "actionable",
				mergeable: "mergeable",
				handedBack: false,
				afkUnsure: 0,
				hold: null,
				holdTakenAt: null,
				autoMerge: false,
				inMergeQueue: false,
				reviewStatus: null,
				files: ["quest/m0/a.md"],
				changes: { "quest/m0/a.md": "added" },
			},
		]);
	});
});

describe("GitHub's files", () => {
	test("reads whole files at a revision, null for one not there, and fails on one GitHub cuts short", async () => {
		const blobs: Record<string, object | null> = {
			"main:a.md": { text: "", isTruncated: false },
			"main:gone.md": null,
			"main:big.md": { text: "cut", isTruncated: true },
			"main:image.png": { text: null, isTruncated: false },
		};
		const github = {
			graphql: async (_: string, variables: Record<string, string>) => ({
				repository: Object.fromEntries(
					Object.entries(variables)
						.filter(([name]) => /^f\d+$/.test(name))
						.map(([name, expression]) => [name, blobs[expression]]),
				),
			}),
		} as unknown as GitHub;
		const read = (...paths: string[]) => fileTexts(github, { owner: "acme", repo: "proj" }, "main", paths);
		expect([...(await read("a.md", "gone.md"))]).toEqual([
			["a.md", ""],
			["gone.md", null],
		]);
		await expect(read("big.md")).rejects.toThrow("whole text");
		await expect(read("image.png")).rejects.toThrow("whole text");
	});

	const HEAD = "a".repeat(40);
	const BASE = "b".repeat(40);
	const MERGE = "c".repeat(40);
	const OPENED = "2026-11-01T00:00:00Z";
	/** The PR's last commit, committed as the PR opened. */
	const head = (fields: object, oid = HEAD) => ({
		nodes: [{ commit: { oid, committedDate: OPENED, status: null, statusCheckRollup: null, ...fields } }],
	});
	const node = (number: number, files: [string, string][], more = false, extra: object = {}) => ({
		number,
		title: "Work",
		url: `https://github.com/acme/proj/pull/${number}`,
		isDraft: false,
		baseRefName: "main",
		headRefName: `quest/m0/${number}`,
		baseRefOid: BASE,
		headRefOid: HEAD,
		createdAt: OPENED,
		updatedAt: "2026-12-01T00:00:00Z",
		work: { nodes: [] },
		baseRef: null,
		mergeable: "MERGEABLE",
		body: "",
		author: { login: "agent" },
		baseRepository: { databaseId: 1 },
		claim: { nodes: [{ commit: { oid: `claim${number}` } }] },
		labels: { nodes: [] },
		timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
		autoMergeRequest: null,
		mergeQueueEntry: null,
		commits: head({}),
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
		idleSince: OPENED,
		idleReason: "actionable",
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
			deps: {},
			graphql: async () => ({ repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } }),
		}) as unknown as GitHub;

	test("reads named PRs as a sweep would, and drops those no longer open", async () => {
		const nodes = [node(9, [["src/z.ts", "MODIFIED"]]), node(2, [["quest/m0/a.md", "ADDED"]])];
		const github = {
			deps: {},
			graphql: async (query: string) => {
				expect(query.match(/pullRequest\(number: \d+\)/g)).toHaveLength(3);
				const [nine, two] = nodes.map((pull) => ({ ...pull, state: "OPEN" }));
				return { repository: { p9: nine, p4: { ...node(4, []), state: "MERGED" }, p2: two } };
			},
		} as unknown as GitHub;
		const repository = { owner: "acme", repo: "proj" };
		expect(await namedPullFiles(github, repository, [9, 4, 2])).toEqual(await openPullFiles(one(...nodes), repository));
		const headRepository = { nameWithOwner: "acme/proj" };
		for (const pull of nodes) Object.assign(pull, { headRepository });
		expect(
			(await namedPullRequests(github, repository, [9, 4, 2])).map(({ number, branch }) => [number, branch]),
		).toEqual([
			[9, "quest/m0/9"],
			[2, "quest/m0/2"],
		]);
	});

	test("finds open PRs by the ends of their branch, across pages", async () => {
		const ref = (name: string, ...numbers: number[]) => ({
			name,
			associatedPullRequests: { nodes: numbers.map((number) => ({ number })) },
		});
		const github = {
			deps: {},
			graphql: async (_query: string, { prefix, after }: Record<string, unknown>) => {
				expect(prefix).toBe("refs/heads/quest-park/");
				const first = after === null;
				return {
					repository: {
						refs: {
							pageInfo: { hasNextPage: first, endCursor: first ? "next" : null },
							// GitHub matches the query anywhere in the name.
							nodes: first ? [ref("a-7", 1), ref("a-7-b", 2)] : [ref("b-7", 3, 4), ref("c-7")],
						},
					},
				};
			},
		} as unknown as GitHub;
		expect(await pullsBetween(github, { owner: "acme", repo: "proj" }, "quest-park/", "-7")).toEqual([1, 3, 4]);
	});

	test("lists every open PR's paths by number, past GraphQL's 100 files through REST, and across pages", async () => {
		const requests: string[] = [];
		const github = {
			deps: {},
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
			{
				...plain(2),
				files: ["quest/m0/a.md", "src/renamed.ts"],
				changes: { "quest/m0/a.md": "added", "src/renamed.ts": "renamed" },
			},
			{ ...plain(5), files: ["README.md"], changes: { "README.md": "removed" } },
			{ ...plain(9), files: ["src/z.ts"], changes: { "src/z.ts": "modified" } },
		]);
		expect(requests).toEqual([
			"graphql null",
			"graphql next",
			"/repos/acme/proj/pulls/2/files?per_page=100",
			"verify 2",
		]);
	});

	test("asks once a page which holds ended, by the label's latest event or the starter's claim", async () => {
		const active = { labels: { nodes: [{ name: "quest:active" }] } };
		const added = (id: string, login: string) => ({
			id,
			createdAt: OPENED,
			label: { name: "quest:active" },
			actor: { login },
		});
		const asked: HeldPull[][] = [];
		const holdEnds: HoldEnds = async (holds) => {
			asked.push(holds);
			return holds.map(({ key }) =>
				key === "live"
					? { unknown: "not found gone", session: "live-session" }
					: { ended: { harness: "claude", session: "s", host: "h", at: OPENED } },
			);
		};
		const github = one(
			node(1, [], false, {
				...active,
				timelineItems: { nodes: [added("old", "someone"), added("ended", "agent")] },
			}),
			node(2, [], false, { ...active, timelineItems: { nodes: [added("live", "agent")] } }),
			node(3, [], false, { isDraft: true }),
			// The event that took it is past the window read.
			node(4, [], false, active),
			node(5, [], false),
		);
		const pulls = await openPullFiles({ ...github, deps: { holdEnds } } as unknown as GitHub, {
			owner: "acme",
			repo: "proj",
		});
		expect(asked).toEqual([
			[
				{ repositoryId: 1, number: 1, key: "ended", login: "agent" },
				{ repositoryId: 1, number: 2, key: "live", login: "agent" },
				{ repositoryId: 1, number: 3, key: "claim3", login: "agent" },
			],
		]);
		expect(pulls[1]!.holder).toEqual({ owner: "agent", session: "live-session" });
		expect(pulls.map(({ idleReason }) => idleReason)).toEqual(["abandoned", "held", "abandoned", "held", "actionable"]);
	});

	test("batches hold-end checks across every open-PR page", async () => {
		const opened = Array.from({ length: 13 }, (_, index) =>
			node(index + 1, [], false, {
				labels: { nodes: [{ name: "quest:active" }] },
				timelineItems: { nodes: [{ id: `hold-${index}`, createdAt: OPENED, label: { name: "quest:active" } }] },
			}),
		);
		const asked: HeldPull[][] = [];
		const github = {
			deps: {
				holdEnds: async (holds: HeldPull[]) => {
					asked.push(holds);
					return holds.map(() => ({ ended: { harness: "codex", session: "s", host: "h", at: OPENED } }));
				},
			},
			graphql: async (_query: string, variables: { after: string | null }) => {
				const first = variables.after === null;
				return {
					repository: {
						pullRequests: {
							pageInfo: { hasNextPage: first, endCursor: first ? "next" : null },
							nodes: first ? opened.slice(0, 12) : opened.slice(12),
						},
					},
				};
			},
		} as unknown as GitHub;
		const pulls = await openPullFiles(github, { owner: "acme", repo: "proj" });
		expect(pulls).toHaveLength(13);
		expect(asked).toHaveLength(1);
		expect(asked[0]).toHaveLength(13);
	});

	test("reads each PR's triage state from the same sweep", async () => {
		const labeled = (name: string, createdAt: string) => ({
			id: `${name}@${createdAt}`,
			createdAt,
			label: { name },
			actor: { login: "agent" },
		});
		const status = (oid: string, state: string, description: string | null) =>
			head({ status: { context: { state, description, createdAt: OPENED } } }, oid);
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
		const triage = ({ number, url: _, files: __, changes: ___, ...rest }: PullFiles) => [number, rest];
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
					idleReason: "queued",
					reviewStatus: { state: "success", description: "quest review passed" },
				},
			],
			[2, { ...base(2), draft: true, author: null, handedBack: true, idleReason: "maintainer" }],
			[
				3,
				{
					...base(3),
					draft: true,
					mergeable: "conflicting",
					idleReason: "held",
					holder: { owner: "agent", session: null },
				},
			],
			[
				4,
				{
					...base(4),
					hold: "quest:active",
					holder: { owner: "agent", session: null },
					holdTakenAt: "2026-11-02T00:00:00Z",
					autoMerge: true,
					idleReason: "held",
				},
			],
			[5, { ...base(5), hold: "quest:active", holdTakenAt: null, idleReason: "held" }],
			[6, base(6)],
			[7, { ...base(7), reviewStatus: { state: "failure", description: null } }],
			[8, base(8)],
			[9, { ...base(9), afkUnsure: 2 }],
		]);
		// No PR body travels in the answer.
		expect(JSON.stringify(pulls)).not.toContain("Maintainer: pick one");
	});

	test("dates the last work by a person, a push, a hold, or a review, never by a bot or an edit", async () => {
		const AT = "2026-11-20T00:00:00Z";
		const post = (type: string, association: string, kind = "User") => ({
			__typename: type,
			[type === "IssueComment" ? "createdAt" : "submittedAt"]: AT,
			authorAssociation: association,
			author: { __typename: kind },
		});
		const label = (type: string, name: string) => ({ __typename: type, createdAt: AT, label: { name } });
		const work = (event: object) => ({ work: { nodes: [event] } });
		const cases: [object, string][] = [
			[work(post("IssueComment", "MEMBER")), AT],
			[work(post("PullRequestReview", "COLLABORATOR")), AT],
			[work({ ...post("PullRequestReview", "OWNER"), submittedAt: null }), OPENED],
			[work(post("IssueComment", "NONE")), OPENED],
			[work(post("IssueComment", "MEMBER", "Bot")), OPENED],
			[work({ ...post("IssueComment", "MEMBER"), author: null }), OPENED],
			[work(label("LabeledEvent", "quest:active")), AT],
			[work(label("UnlabeledEvent", "quest:active")), AT],
			[work(label("LabeledEvent", "bug")), OPENED],
			[work({ __typename: "HeadRefForcePushedEvent", createdAt: AT }), AT],
			[{ commits: head({ committedDate: AT }) }, AT],
			// Its author sets a commit's date, so one in the future counts only up to the PR's last update.
			[{ commits: head({ committedDate: "2099-01-01T00:00:00Z" }) }, "2026-12-01T00:00:00Z"],
			[{ commits: head({ status: { context: { state: "FAILURE", description: null, createdAt: AT } } }) }, AT],
		];
		const pulls = await openPullFiles(one(...cases.map(([extra], i) => node(i + 1, [], false, extra))), repo);
		expect(pulls.map((pull) => pull.idleSince)).toEqual(cases.map(([, at]) => at));
	});

	test("reads a lock from the head's failing review and running checks from what the base requires", async () => {
		const review = (state: string, description: string) => ({
			commits: head({ status: { context: { state, description, createdAt: OPENED } } }),
		});
		const run = (name: string, app: number, status = "IN_PROGRESS", id = 1) => ({
			__typename: "CheckRun",
			databaseId: id,
			name,
			status,
			conclusion: status === "COMPLETED" ? "SUCCESS" : null,
			completedAt: null,
			checkSuite: {
				status,
				app: { databaseId: app },
				workflowRun: { file: { path: `.github/workflows/${name}.yml`, repositoryName: "acme/proj" } },
			},
		});
		const baseRef = {
			refUpdateRule: { requiredStatusCheckContexts: ["classic"] },
			rules: {
				nodes: [
					{ parameters: null },
					{
						parameters: {
							requiredStatusChecks: [
								{ context: "build", integrationId: 5 },
								{ context: "quest land", integrationId: null },
							],
						},
					},
					{ parameters: { workflows: [{ path: ".github/workflows/policy.yml" }] } },
				],
			},
		};
		const checks = (...nodes: object[]) => ({
			baseRef,
			commits: head({ statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false } } } }),
		});
		const pending = (context: string) => ({
			__typename: "StatusContext",
			context,
			state: "PENDING",
			createdAt: AT,
		});
		const AT = "2026-11-02T00:00:00Z";
		const cases: [object, string][] = [
			[review("FAILURE", "Review: findings open"), "actionable"],
			[checks(run("build", 5)), "checks"],
			[checks(run("policy", 9)), "checks"],
			[checks(pending("classic")), "checks"],
			// Another app's check of the same name, an optional check, the gate's own, and a run a newer one replaced.
			[checks(run("build", 6)), "actionable"],
			[checks(run("docs", 5)), "actionable"],
			[checks(pending("quest land")), "actionable"],
			[checks({ ...pending("classic"), state: "EXPECTED" }), "actionable"],
			// Auto-merge stays on through a conflict and a failed required check, which leave it stuck.
			[{ autoMergeRequest: { enabledAt: OPENED } }, "queued"],
			[{ autoMergeRequest: { enabledAt: OPENED }, mergeable: "CONFLICTING" }, "actionable"],
			[
				{ ...checks({ ...pending("classic"), state: "FAILURE" }), autoMergeRequest: { enabledAt: OPENED } },
				"actionable",
			],
			[checks(run("build", 5), run("build", 5, "COMPLETED", 2)), "actionable"],
			[{ ...checks(run("build", 5)), baseRef: null }, "actionable"],
		];
		const pulls = await openPullFiles(one(...cases.map(([extra], i) => node(i + 1, [], false, extra))), repo);
		expect(pulls.map((pull) => pull.idleReason as string)).toEqual(cases.map(([, reason]) => reason));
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
	async function listing(
		trees: Record<string, unknown>,
		live: object = {},
		count = 3000,
		merge: string | null = MERGE,
	) {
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
			deps: {},
			graphql: async (query: string, variables: { number?: number }) => {
				expect(query).toContain("baseRefOid");
				if (variables.number === 4) return { repository: { pullRequest: node(4, [["fresh", "ADDED"]], false, live) } };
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
		const { files, pulls } = await openPullFilesAndPulls(github, repo);
		expect(pulls.map(({ pull }) => [pull.number, pull.sha])).toEqual(files.map((each) => [each.number, each.headSha]));
		return files;
	}

	test.each([3000, 3001])("lists all %i paths alongside a small PR", async (count) => {
		const files = Array.from({ length: count }, (_, i) => `f${i}`);
		expect(
			await listing({
				before: tree(),
				after: tree(...files.map((path) => entry(path))),
			}),
		).toEqual([
			{ ...plain(4), files, changes: Object.fromEntries(files.map((path) => [path, "added"])) },
			{ ...plain(9), files: ["small"], changes: { small: "added" } },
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
		expect(pulls[0]!.changes).toMatchObject({
			edit: "modified",
			sub: "modified",
			wasDir: "added",
			"wasDir/deep/ x\\y\n": "removed",
			wasFile: "removed",
			"wasFile/child/leaf": "added",
		});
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
				changes: { fresh: "added" },
			});
	});
	test("rejects continued drift after a retry", async () => {
		let revision = 0;
		const github = {
			deps: {},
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
		const github = { deps: {}, graphql: async () => ({ repository: null }) } as unknown as GitHub;
		await expect(openPullFiles(github, { owner: "acme", repo: "proj" })).rejects.toThrow(
			"cannot read acme/proj; check the repository and token",
		);
	});
});
