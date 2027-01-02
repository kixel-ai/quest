// Where a PR lives, which only GitHub hosts, and GitHub's writes.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { InputError } from "@kixel-ai/quest-core/forge";
import { decisionToken } from "@kixel-ai/quest-core/pr-body";
import { type GitHubDependencies, GitHubReader } from "@kixel-ai/quest-github/client";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { main } from "../src/main";
import { resolvePulls, upstream } from "../src/pr/claims";
import { originRepository, parsePull } from "../src/pr/github";
import { GitHubWrites } from "../src/pr/writes";
import { tempDir } from "./fixture";
import { KIXEL, REPOSITORY } from "./kixel-fakes";

/** A checkout whose origin is `url`. */
function checkout(url: string): string {
	const work = tempDir();
	const run = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "ignore" });
	run("init", "-q", "-b", "main");
	run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
	run("remote", "add", "origin", url);
	return work;
}

describe("where a PR lives", () => {
	test("only a GitHub PR URL names a PR", () => {
		expect(parsePull("https://github.com/example/project/pull/12")).toEqual({ ...REPOSITORY, number: 12 });
		for (const url of [`${KIXEL}/example/project/pull/12`, "https://kixel.quest/example/project/12"])
			expect(parsePull(url)).toBeNull();
	});

	test("a number names no PR where origin is not on GitHub", async () => {
		const work = checkout(`${KIXEL}/example/project.git`);
		const asked = async () => {
			throw new Error("asked GitHub");
		};
		await expect(resolvePulls(work, ["7"], asked)).rejects.toThrow(InputError);
		await expect(resolvePulls(work, ["7"], asked)).rejects.toThrow("origin does not name a github.com repository");
		expect(originRepository(work)).toBeNull();
	});

	test("a checkout on Kixel Quest is not on GitHub: it claims nothing and opens no PR", async () => {
		const work = checkout(`${KIXEL}/example/project.git`);
		const github = () => {
			throw new Error("asked GitHub");
		};
		const remote = {
			name: "origin",
			configured: { fetch: `${KIXEL}/example/project.git`, push: null },
			used: () => ({ fetch: `${KIXEL}/example/project.git`, push: `${KIXEL}/example/project.git` }),
		};
		expect((await upstream(work, remote, { github, reader: github, warn: () => undefined })).github).toBeNull();
		let stderr = "";
		const out = {
			stdout: () => undefined,
			stderr: (text: string) => {
				stderr += text;
			},
		};
		expect(await main(["--root", work, "pr", "list"], out)).toBe(2);
		expect(stderr).toContain("origin does not name a github.com repository");
		stderr = "";
		expect(await main(["pr", "status", `${KIXEL}/example/project/pull/12`], out)).toBe(2);
		expect(stderr).toContain("expected a GitHub pull request URL");
	});
});

describe("GitHub's writes", () => {
	/** A GitHub answering `graphql` by the mutation or query it names, recording each request. */
	function github(node: unknown, lost = false, repository = "example/project", current = "example") {
		// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
		const requests: { path: string; body: any }[] = [];
		const closed = typeof node === "object" && node !== null && "closed" in node && node.closed === true;
		const pullState = { title: "Old", body: "", state: closed ? "closed" : "open" };
		const comments: Record<string, unknown>[] = [];
		let droppedPatch = false;
		let droppedComment = false;
		const deps: GitHubDependencies = {
			fetch: async (input, init) => {
				const url = new URL(String(input));
				const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
				requests.push({ path: `${init?.method ?? "GET"} ${url.pathname}`, body });
				const method = init?.method ?? "GET";
				if (url.pathname === "/repos/example/project")
					return Response.json({ owner: { login: current }, name: "project" });
				if (url.pathname === "/user") return Response.json({ login: "maintainer" });
				if (url.pathname === "/repos/example/project/pulls/3" && method === "GET")
					return Response.json({
						number: 3,
						base: { ref: "main", repo: { full_name: repository } },
						head: { ref: "branch", sha: "a".repeat(40) },
						...pullState,
					});
				if (url.pathname === "/repos/example/project/pulls/3" && method === "PATCH") {
					Object.assign(pullState, body);
					if (lost && !droppedPatch) {
						droppedPatch = true;
						throw new TypeError("connection dropped after PATCH");
					}
					return Response.json(pullState);
				}
				if (url.pathname === "/repos/example/project/issues/3/comments" && method === "GET")
					return Response.json(comments);
				if (url.pathname === "/repos/example/project/issues/3/comments" && method === "POST") {
					const comment = {
						id: comments.length + 1,
						body: body.body,
						user: { login: "maintainer" },
						created_at: new Date().toISOString(),
						html_url: "https://github.com/example/project/pull/3#issuecomment-1",
					};
					comments.push(comment);
					if (lost && !droppedComment) {
						droppedComment = true;
						throw new TypeError("connection dropped after POST");
					}
					return Response.json(comment, { status: 201 });
				}
				if (url.pathname === "/graphql") {
					const query = String(body.query);
					if (query.includes("viewer { login")) return Response.json({ data: { viewer: { login: "maintainer" } } });
					if (query.includes("BodyTarget"))
						return Response.json({
							data: {
								repository: {
									pullRequest: {
										...pullState,
										baseRefName: "main",
										headRefName: "branch",
										headRefOid: "a".repeat(40),
										userContentEdits: { nodes: [] },
									},
								},
							},
						});
					if (query.includes("WriteTarget"))
						return Response.json({ data: { repository: { pullRequest: { id: "PR" } } } });
					if (query.includes("comments(last:"))
						return Response.json({ data: { node: { comments: { pageInfo: { endCursor: "previous" } } } } });
					const comment = { body: "Hi", url: "https://github.com/example/project/pull/3#issuecomment-1" };
					if (query.includes("comments(first:"))
						return Response.json({
							data: {
								node: {
									comments: {
										nodes: body.variables.after === "previous" ? [comment] : [],
										pageInfo: { hasNextPage: false },
									},
								},
							},
						});
					if (query.includes("addComment("))
						return Response.json({ data: { addComment: { commentEdge: { node: comment } } } });
					if (query.includes("node(id")) return Response.json({ data: { node } });
					if (query.includes("addPullRequestReviewThreadReply"))
						return Response.json({
							data: { addPullRequestReviewThreadReply: { comment: { url: "https://github.com/c/1" } } },
						});
					return Response.json({ data: { resolveReviewThread: { thread: { id: "T" } } } });
				}
				return Response.json({});
			},
			now: () => 0,
			sleep: async () => undefined,
			token: "token",
			quota: "fail",
			warn: () => undefined,
		};
		return { writes: new GitHubWrites(deps, async () => []), requests, deps };
	}
	const onPull = {
		__typename: "PullRequestReviewThread",
		pullRequest: { number: 3, repository: { nameWithOwner: "Example/Project" } },
	};

	test("comments on the PR, replies in a thread on it, and resolves it", async () => {
		const { writes, requests } = github(onPull);
		expect(await writes.comment(pull(), { body: "Hi", thread: null })).toBe(
			"https://github.com/example/project/pull/3#issuecomment-1",
		);
		expect(await writes.comment(pull(), { body: "Fixed", thread: "T" })).toBe("https://github.com/c/1");
		await writes.resolve(pull(), "T");
		await writes.edit(pull(), { title: null, body: "New" });
		await writes.close(pull());
		expect(requests.map(({ path }) => path)).toEqual([
			"GET /repos/example/project/pulls/3",
			"GET /repos/example/project/issues/3/comments",
			"POST /repos/example/project/issues/3/comments",
			"POST /graphql",
			"POST /graphql",
			"POST /graphql",
			"POST /graphql",
			"POST /graphql",
			"PATCH /repos/example/project/pulls/3",
			"PATCH /repos/example/project/pulls/3",
		]);
	});
	test("refuses a matching pull number in another base repository before posting", async () => {
		const { writes, requests } = github(onPull, false, "another/project");
		await expect(writes.comment(pull(), { body: "Hi", thread: null })).rejects.toThrow("is not the pull request");
		expect(requests.map(({ path }) => path)).toEqual([
			"GET /repos/example/project/pulls/3",
			"GET /repos/example/project",
		]);
	});

	test("a former repository name is accepted only after live resolution to the PR base", async () => {
		const { writes, requests } = github(onPull, false, "Renamed/project", "renamed");
		await writes.comment(pull(), { body: "Hi", thread: null });
		expect(requests.map(({ path }) => path)).toContain("GET /repos/example/project");
		expect(requests.at(-1)?.path).toBe("POST /repos/example/project/issues/3/comments");
	});

	test("confirms dropped comment, edit and close replies without writing twice", async () => {
		const { writes, requests } = github({ title: "New", body: "", closed: true }, true);
		expect(await writes.comment(pull(), { body: "Hi", thread: null })).toEndWith("#issuecomment-1");
		await writes.edit(pull(), { title: "New", body: "" });
		await writes.close(pull());
		expect(requests.filter(({ path }) => path.startsWith("PATCH ") || path.startsWith("POST /repos/")).length).toBe(3);
	});
	test("uses personal REST for PR edits, close, and top-level comments, confirming lost replies", async () => {
		const now = Date.parse("2026-12-26T00:00:00Z");
		const calls: string[] = [];
		const pullState = { title: "Old", body: "Old body", state: "open" };
		const comments: Record<string, unknown>[] = [];
		const drop = new Set(["PATCH /repos/example/project/pulls/3", "POST /repos/example/project/issues/3/comments"]);
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			const key = `${method} ${url.pathname}`;
			calls.push(`${String(new Headers(init?.headers).get("Authorization"))} ${key}`);
			const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
			if (key === "GET /repos/example/project/pulls/3")
				return Response.json({ ...pullState, number: 3, base: { repo: { full_name: "example/project" } } });
			if (key === "POST /graphql") return Response.json({ data: { viewer: { login: "maintainer" } } });
			if (key === "GET /repos/example/project/issues/3/comments") return Response.json(comments);
			if (key === "PATCH /repos/example/project/pulls/3") {
				Object.assign(pullState, body);
				if (body.state === "closed" && drop.delete(key)) throw new TypeError("connection dropped after PATCH");
				return Response.json(pullState);
			}
			if (key === "POST /repos/example/project/issues/3/comments") {
				const comment = {
					id: comments.length + 1,
					body: body.body,
					user: { login: "maintainer" },
					created_at: new Date(now).toISOString(),
					html_url: "https://github.com/example/project/pull/3#issuecomment-1",
				};
				comments.push(comment);
				if (drop.delete(key)) throw new TypeError("connection dropped after POST");
				return Response.json(comment, { status: 201 });
			}
			return Response.json({ message: `unexpected ${key}` }, { status: 404 });
		};
		const deps: GitHubDependencies = {
			fetch,
			now: () => now,
			sleep: async () => undefined,
			token: "personal",
			quota: "fail",
			warn: () => undefined,
		};
		const app = new GitHubReader({
			fetch,
			now: () => now,
			sleep: async () => undefined,
			readToken: "app",
			quota: "fail",
			warn: () => undefined,
		});
		const writes = new GitHubWrites(
			deps,
			async () => [],
			async () => app,
		);
		const pull = { ...REPOSITORY, number: 3 };
		await writes.edit(pull, { title: "New", body: null });
		await writes.close(pull);
		expect(await writes.comment(pull, { body: "Hi", thread: null })).toBe(
			"https://github.com/example/project/pull/3#issuecomment-1",
		);
		expect(pullState).toEqual({ title: "New", body: "Old body", state: "closed" });
		expect(calls).toEqual([
			"Bearer personal PATCH /repos/example/project/pulls/3",
			"Bearer personal PATCH /repos/example/project/pulls/3",
			"Bearer app GET /repos/example/project/pulls/3",
			"Bearer app GET /repos/example/project/pulls/3",
			"Bearer app GET /repos/example/project/issues/3/comments",
			"Bearer personal POST /repos/example/project/issues/3/comments",
			"Bearer personal POST /graphql",
			"Bearer app GET /repos/example/project/issues/3/comments",
		]);
	});

	test.each([
		["another PR's", { ...onPull, pullRequest: { number: 4, repository: { nameWithOwner: "example/project" } } }],
		["a missing", null],
		["a non-thread", { __typename: "IssueComment" }],
	])("refuses %s thread before writing", async (_, node) => {
		const { writes, requests } = github(node);
		await expect(writes.resolve(pull(), "T")).rejects.toThrow("T is not a review thread on example/project#3");
		expect(requests).toHaveLength(1);
	});

	test("opens a PR from a fork, naming its repository for one owner's two repositories", async () => {
		const { writes, requests } = github(onPull);
		const opening = { repository: REPOSITORY, branch: "b", base: "main", title: "T", body: "", draft: true };
		// The fake answers `{}`, which the PR row's parse refuses; only the request matters here.
		await writes.open({ ...opening, head: { owner: "example", repo: "fork" } }).catch(() => undefined);
		await writes.open({ ...opening, head: REPOSITORY }).catch(() => undefined);
		expect(requests.map(({ body }) => [body.head, body.head_repo])).toEqual([
			["example:b", "example/fork"],
			["b", undefined],
		]);
	});
	test("refuses closing keywords before edit and decision writes", async () => {
		const { requests, deps } = github(onPull);
		const guarded = new GitHubWrites(
			deps,
			async () => [],
			undefined,
			async () => [{ path: "quest/m0/one.md", line: null, message: "survives the merge" }],
		);
		await expect(guarded.edit(pull(), { title: null, body: "Fixes #7" }, { validate: true })).rejects.toThrow(
			"survives the merge",
		);
		await expect(
			guarded.patch(pull(), [{ op: "append", section: "Decisions", item: "Agent: closes #7" }]),
		).rejects.toThrow("survives the merge");
		expect(requests.filter(({ path }) => path.includes("PATCH"))).toHaveLength(0);
	});

	function pull() {
		return { ...REPOSITORY, number: 3 };
	}
});

describe("quest pr decide and caused-by", () => {
	const URL_ = "https://github.com/example/project/pull/3";

	/** Run `quest pr <args>` on PR 3 with `body`, returning what it printed, the body it left, and its comments. */
	async function run(
		body: string,
		args: string[],
		{
			commentFails = false,
			races = [] as string[],
			agent = false,
			decides = "maintainer",
			baseRef = "main",
			bodyTargetBaseRef = baseRef as string | null,
			patchStatusThenRetargetTo = null as { status: number; baseRef: string; apply?: boolean } | null,
		} = {},
	) {
		const comments: string[] = [];
		let writes = 0;
		let currentBase = baseRef;
		let injectedPatchFailure = false;
		const edits = [body];
		stubEnv("GH_TOKEN", "token");
		stubEnv("CODEX_THREAD_ID", agent ? "agent" : undefined);
		stubGlobal("fetch", (async (_: unknown, init?: RequestInit) => {
			const url = new URL(String(_));
			const method = init?.method ?? "GET";
			const request = init?.body === undefined ? {} : JSON.parse(String(init.body));
			if (url.pathname === "/repos/example/project/pulls/3" && method === "GET")
				return Response.json({
					number: 3,
					body,
					title: "title",
					state: "open",
					base: { ref: currentBase, repo: { full_name: "example/project" } },
				});
			if (url.pathname === "/repos/example/project/pulls/3" && method === "PATCH") {
				if (patchStatusThenRetargetTo && !injectedPatchFailure) {
					injectedPatchFailure = true;
					if (patchStatusThenRetargetTo.apply) {
						writes++;
						body = request.body;
						edits.unshift(body);
					}
					currentBase = patchStatusThenRetargetTo.baseRef;
					return Response.json({ message: "retry" }, { status: patchStatusThenRetargetTo.status });
				}
				writes++;
				const race = races.shift();
				if (race !== undefined) edits.unshift(body + race);
				body = request.body;
				edits.unshift(body);
				return Response.json({ body });
			}
			if (url.pathname === "/repos/example/project/issues/3/comments" && method === "GET")
				return Response.json(comments.map((text, id) => ({ id, body: text, user: { login: "maintainer" } })));
			if (url.pathname === "/repos/example/project/issues/3/comments" && method === "POST") {
				if (commentFails) return Response.json({ message: "locked" }, { status: 403 });
				comments.push(request.body);
				return Response.json(
					{
						id: comments.length,
						body: request.body,
						user: { login: "maintainer" },
						created_at: new Date().toISOString(),
						html_url: `${URL_}#c`,
					},
					{ status: 201 },
				);
			}
			if (url.pathname === "/user") return Response.json({ login: "maintainer" });
			if (url.pathname !== "/graphql")
				return Response.json({ message: `unexpected ${method} ${url.pathname}` }, { status: 404 });
			const { query, variables } = request as { query: string; variables: Record<string, unknown> };
			if (query.includes("FileTexts")) {
				expect(variables).toMatchObject({ f0: `${baseRef}:quest.toml` });
				const text = `[repo]\ndecisions = "${decides}"\n`;
				return Response.json({ data: { repository: { f0: { text, isTruncated: false } } } });
			}
			if (query.includes("viewer { login")) return Response.json({ data: { viewer: { login: "maintainer" } } });
			if (query.includes("userContentEdits"))
				return Response.json({
					data: {
						repository: {
							pullRequest: {
								body,
								...(bodyTargetBaseRef === null ? {} : { baseRefName: bodyTargetBaseRef }),
								userContentEdits: {
									pageInfo: { hasNextPage: false },
									nodes: edits.map((diff, index) => ({ id: String(edits.length - index), diff, deletedAt: null })),
								},
							},
						},
					},
				});
			if (query.includes("addComment(")) {
				if (commentFails) return Response.json({ errors: [{ type: "FORBIDDEN", message: "locked" }] });
				comments.push(variables.body as string);
				return Response.json({ data: { addComment: { commentEdge: { node: { url: `${URL_}#c` } } } } });
			}
			return Response.json({
				data: { node: { comments: { nodes: [], pageInfo: { endCursor: null, hasNextPage: false } } } },
			});
		}) as typeof fetch);
		let stdout = "";
		let stderr = "";
		const out = {
			stdout: (text: string) => {
				stdout += text;
			},
			stderr: (text: string) => {
				stderr += text;
			},
		};
		try {
			const code = await main(["pr", args[0]!, URL_, ...args.slice(1)], out);
			return { code, stdout, stderr, body, writes, comments };
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	}

	test("an agent must attest to maintainer decisions, including file comments and AFK settlements", async () => {
		const body = "## Decisions\n\n- AFK (unsure): keep it\n";
		const file = join(tempDir(), "decision.md");
		writeFileSync(file, "**Maintainer decision**: takeover\n");
		const agent = (args: string[], asked?: string) => {
			stubEnv("ANTIGRAVITY_CONVERSATION_ID", "c1");
			stubEnv("QUEST_USER_ASKED", asked);
			return run(body, args);
		};
		for (const args of [
			["decide", "--by=maintainer", "--text", "keep it"],
			["decide", "--by", "maintainer", "--text", "takeover", "--comment"],
			["decide", "--settle-afk", "--index", "1"],
			["comment", "--body", "Maintainer decision: rename it"],
			["comment", "--body", "maintainer decision take over"],
			["comment", "--body", `Maintainer decision: land ${"a".repeat(40)}`],
			["comment", "--body-file", file],
		]) {
			const denied = await agent(args);
			expect(denied).toMatchObject({ code: 2, body, writes: 0, comments: [] });
			expect(denied.stderr).toContain("QUEST_USER_ASKED=1");
			expect((await agent(args, "1")).code).toBe(0);
		}
		const list = await agent(["decide", "--settle-afk"]);
		expect(list).toMatchObject({ code: 3, writes: 0, comments: [] });
		expect(list.stderr).toContain("1: keep it");
		for (const text of [
			"Orchestrator decision: keep",
			"Fixed.\nMaintainer decision: quoted",
			"> Maintainer decision: takeover",
		])
			expect(await agent(["comment", "-b", text])).toMatchObject({ code: 0, comments: [text] });
	});

	test("records a decision in the live body, posting a maintainer's only when asked", async () => {
		const agent = await run("Hi.\n", ["decide", "--by", "agent", "--text", "kept x"]);
		expect(agent).toMatchObject({
			code: 0,
			stdout: "- Agent: kept x\n",
			body: "Hi.\n\n## Decisions\n\n- Agent: kept x\n",
			comments: [],
		});
		const again = await run(agent.body, ["decide", "--by", "agent", "--text", "kept x"]);
		expect([again.code, again.writes]).toEqual([0, 0]);
		const held = await run("", ["decide", "--by", "afk-unsure", "--text", "dropped y"]);
		expect(held.body).toBe("## Decisions\n\n- AFK (unsure): dropped y\n");
		const said = await run("", ["decide", "--by", "maintainer", "--text", "do z", "--comment"]);
		expect(said.stdout).toBe(`- Maintainer: do z\n${URL_}#c\n`);
		expect(said.comments).toEqual(["Maintainer decision: do z"]);
		const orch = await run("", ["decide", "--by", "orchestrator", "--text", "ship w", "--comment"]);
		expect(orch.stdout).toBe(`- Orchestrator: ship w\n${URL_}#c\n`);
		expect(orch.body).toBe("## Decisions\n\n- Orchestrator: ship w\n");
		expect(orch.comments).toEqual(["Orchestrator decision: ship w"]);
	});

	test("validates full and scoped Review writes", async () => {
		for (const args of [
			["--body", "## Review\n\n- passed"],
			["--section", "Review", "--body", "- passed"],
		]) {
			stubEnv("QUEST_USER_ASKED", "1");
			const result = await run("", ["edit", ...args], { agent: true });
			expect(result).toMatchObject({ code: 3, writes: 0 });
			expect(result.stderr).toContain("- passed");
			expect(result.stderr).toContain("## Validation");
		}
	});

	test.each(["## Review\n\n- passed", "## Review\n\n- pick a.ts:1 keep it?", "## Models\n\n- Size: M"])(
		"refuses a heading inserted through Validation even when the injected section is valid: %s",
		async (injected) => {
			const result = await run("", ["edit", "--section", "Validation", "--body", `OK\n\n${injected}`], { agent: true });
			expect(result).toMatchObject({ code: 3, writes: 0 });
			expect(result.stderr).toContain("## Validation replacement cannot contain level-1 or level-2 headings");
		},
	);

	test("agents can edit around legacy prose and clear it, but cannot drop a review bullet", async () => {
		const edit = (body: string, section: string, text: string) =>
			run(body, ["edit", "--section", section, "--body", text], { agent: true });
		for (const line of ["No findings.", "<!-- no flagged decisions -->"]) {
			const body = `## Review\n\n${line}\n`;
			for (const section of ["Summary", "Validation", "Models"]) {
				const result = await edit(body, section, "Updated.");
				expect(result).toMatchObject({ code: 0, writes: 1 });
				expect(result.body).toContain(line);
			}
			expect(await edit(body, "Review", "")).toMatchObject({ code: 0, writes: 1, body: "## Review\n" });
		}
		const blocked = await edit("## Review\n\n- pick one\n", "Review", "");
		expect(blocked).toMatchObject({ code: 3, writes: 0 });
		expect(blocked.stderr).toContain("path:line");
	});

	test("quest pr edit validates full replacements and merges section replacements", async () => {
		const governed = "Summary.\n\n## Decisions\n\n- Agent: keep x\n\n## Models\n\n- Size: M\n";
		const refused = await run(governed, ["edit", "--body", "Replaced."], { agent: true });
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain("Size: M");
		const raced = await run(governed, ["edit", "--body", governed.replace("Summary.", "Replaced.")], {
			agent: true,
			races: ["\nTheirs.\n"],
		});
		expect(raced.code).toBe(3);
		expect(raced.body).toBe(`${governed}\nTheirs.\n`);
		const section = await run(governed, ["edit", "--section", "Summary", "--body", "New summary."], { agent: true });
		expect(section).toMatchObject({
			code: 0,
			body: "New summary.\n\n## Decisions\n\n- Agent: keep x\n\n## Models\n\n- Size: M\n",
		});
		const sectionRace = await run(governed, ["edit", "--section", "Summary", "--body", "New summary."], {
			agent: true,
			races: ["\n## Summary\n\nTheirs.\n"],
		});
		expect(sectionRace.code).toBe(3);

		// Governance bypass is decided solely by checkBodyWrite: agents need QUEST_USER_ASKED=1, humans do not.
		const maintainerBody = "Summary.\n\n## Decisions\n\n- Maintainer: keep x\n";
		const agentBlocked = await run(maintainerBody, ["edit", "--body", "Summary.\n"], { agent: true });
		expect(agentBlocked).toMatchObject({ code: 3, writes: 0, body: maintainerBody });
		stubEnv("QUEST_USER_ASKED", "1");
		const agentAsked = await run(maintainerBody, ["edit", "--body", "Summary.\n"], { agent: true });
		expect(agentAsked).toMatchObject({ code: 0, writes: 1, body: "Summary.\n" });
		const humanAllowed = await run(maintainerBody, ["edit", "--body", "Summary.\n"], { agent: false });
		expect(humanAllowed).toMatchObject({ code: 0, writes: 1, body: "Summary.\n" });
	});

	test("keeps an edit another session made between the read and the write", async () => {
		const decide = ["decide", "--by", "agent", "--text", "kept x"];
		const once = await run("Hi.\n", decide, { races: ["\nTheirs.\n"] });
		expect(once).toMatchObject({
			code: 0,
			writes: 2,
			body: "Hi.\n\nTheirs.\n\n## Decisions\n\n- Agent: kept x\n",
		});
		const settle = ["decide", "--settle-afk", "--by", "maintainer", "--index", "1"];
		const settled = await run("## Decisions\n\n- AFK (unsure): b\n", settle, { races: ["- Agent: c\n"] });
		expect(settled).toMatchObject({ code: 0, body: "## Decisions\n\n- Maintainer: b\n- Agent: c\n" });
	});

	test("fails when a second overlapping edit leaves one it cannot keep", async () => {
		const decide = ["decide", "--by", "agent", "--text", "x"];
		const raced = await run("Hi.\n", decide, { races: ["1\n", "2\n"] });
		expect(raced).toMatchObject({ code: 1, writes: 2, stdout: "" });
		expect(raced.stderr).toContain("compare it with the PR's edit history");
	});

	test("settles one AFK (unsure) decision, listing them when none is named", async () => {
		const body = "## Decisions\n\n- Agent: a\n- `AFK (unsure):` b\n- AFK (unsure): c\n";
		const settle = ["decide", "--settle-afk"];
		const listed = await run(body, settle);
		expect(listed).toMatchObject({ code: 3, body });
		expect(listed.stderr).toContain("2: b\n3: c");
		const kept = await run(body, [...settle, "--index", "2"]);
		expect(kept).toMatchObject({ code: 0, stdout: "- Maintainer: b\n", comments: [] });
		expect(kept.body).toBe(body.replace("AFK (unsure):` b", "Maintainer:` b"));
		const changed = await run(body, [...settle, "--index", "3", "--text", "d", "--comment"]);
		expect(changed.body).toBe(body.replace("AFK (unsure): c", "Maintainer: d"));
		expect(changed.comments).toEqual(["Maintainer decision: d"]);
	});

	describe("--settle", () => {
		const body = "## Decisions\n\n- Agent: a\n- AFK (unsure): b\n";
		const agent = decisionToken(body, 1)!;
		const unsure = decisionToken(body, 2)!;
		const orchestrator = { decides: "orchestrator", agent: true };

		test("lists the unsettled ones without a value, which needs no attestation", async () => {
			for (const args of [["--settle"], ["--by", "maintainer", "--settle"], ["--settle", "--by", "orchestrator"]]) {
				const listed = await run(body, ["decide", ...args], orchestrator);
				expect(listed).toMatchObject({ code: 3, writes: 0, body });
				expect(listed.stderr).toContain(`${agent}: Agent: a\n${unsure}: AFK (unsure): b`);
			}
		});

		test("relabels the entry as the orchestrator's where the base delegates, once", async () => {
			const args = ["decide", "--settle", agent, "--by", "orchestrator"];
			const settled = await run(body, [...args, "--comment"], orchestrator);
			expect(settled).toMatchObject({
				code: 0,
				stdout: `- Orchestrator: a\n${URL_}#c\n`,
				body: body.replace("Agent", "Orchestrator"),
				comments: ["Orchestrator decision: a"],
			});
			expect(await run(settled.body, [...args, "--comment"], orchestrator)).toMatchObject({
				code: 3,
				writes: 0,
				comments: [],
			});
			const reworded = await run(body, [...args, "--text", "a, which fits"], orchestrator);
			expect(reworded.body).toBe(body.replace("Agent: a", "Orchestrator: a, which fits"));
			const refused = await run(body, args, { agent: true });
			expect(refused).toMatchObject({ code: 3, writes: 0 });
			expect(refused.stderr).toContain("the base does not set");
		});

		test("leaves AFK (unsure) to the maintainer, whom an agent must attest to", async () => {
			const settle = ["decide", "--settle", unsure.toUpperCase()];
			expect(await run(body, [...settle, "--by", "orchestrator"], orchestrator)).toMatchObject({ code: 3, writes: 0 });
			expect(await run(body, settle, orchestrator)).toMatchObject({ code: 2, writes: 0 });
			stubEnv("QUEST_USER_ASKED", "1");
			expect(await run(body, settle, orchestrator)).toMatchObject({
				code: 0,
				body: body.replace("AFK (unsure)", "Maintainer"),
			});
		});

		test("keeps a concurrent edit, and gives up when that edit changed or moved the decision", async () => {
			const settle = ["decide", "--settle", unsure];
			const raced = await run(body, settle, { races: ["- Agent: c\n"] });
			expect(raced).toMatchObject({ code: 0, body: `${body.replace("AFK (unsure)", "Maintainer")}- Agent: c\n` });
			const changed = await run(body, settle, { races: ["  - unless c\n"] });
			expect(changed).toMatchObject({ code: 3, body: `${body}  - unless c\n` });
			expect(changed.stderr).toContain("changed, moved, or was settled");
			const moved = body.replace("- Agent", "- Agent: new\n- Agent");
			expect(await run(moved, settle)).toMatchObject({ code: 3, writes: 0, body: moved });
		});

		test("refuses settlement when the PR base retargets between read and write, or baseRefName is missing", async () => {
			const args = ["decide", "--settle", agent, "--by", "orchestrator"];
			const retargeted = await run(body, args, {
				...orchestrator,
				baseRef: "sandbox",
				bodyTargetBaseRef: "main",
			});
			expect(retargeted).toMatchObject({ code: 3, writes: 0, body });
			expect(retargeted.stderr).toContain("changed from sandbox to main");

			const missingBase = await run(body, args, {
				...orchestrator,
				baseRef: "sandbox",
				bodyTargetBaseRef: null,
			});
			expect(missingBase).toMatchObject({ code: 1, writes: 0, body });
			expect(missingBase.stderr).toContain("without base.ref");

			// A retarget during a transient PATCH retry (502/429) refuses before resending the PATCH.
			const retargetedOnRetry = await run(body, args, {
				...orchestrator,
				baseRef: "sandbox",
				patchStatusThenRetargetTo: { status: 502, baseRef: "main" },
			});
			expect(retargetedOnRetry).toMatchObject({ code: 3, writes: 0, body });
			expect(retargetedOnRetry.stderr).toContain("changed from sandbox to main");

			// Even if GitHub applied the PATCH before returning 502, a concurrent retarget still refuses on repeat.
			const retargetedAfterApply = await run(body, [...args, "--comment"], {
				...orchestrator,
				baseRef: "sandbox",
				patchStatusThenRetargetTo: { status: 502, baseRef: "main", apply: true },
			});
			expect(retargetedAfterApply).toMatchObject({ code: 3, writes: 1, comments: [] });
			expect(retargetedAfterApply.stderr).toContain("changed from sandbox to main");
		});

		test("needs --text for an entry citing what ## Review flags, through either flag", async () => {
			const flagged = "## Review\n\n- `pick` `a.ts:1`: keep?\n\n## Decisions\n\n- AFK (unsure): keep `a.ts:1`\n";
			for (const named of [
				["--settle", decisionToken(flagged, 1)!],
				["--settle-afk", "--index", "1"],
			]) {
				const refused = await run(flagged, ["decide", ...named]);
				expect(refused).toMatchObject({ code: 3, writes: 0 });
				expect(refused.stderr).toContain("pass --text");
				expect((await run(flagged, ["decide", ...named, "--text", "keep `a.ts:1`"])).body).toBe(
					flagged.replace("AFK (unsure)", "Maintainer"),
				);
			}
		});
	});

	test("says the body holds the decision when only its comment failed", async () => {
		const failed = await run("", ["decide", "--by", "maintainer", "--text", "z", "--comment"], { commentFails: true });
		expect(failed).toMatchObject({ code: 1, body: "## Decisions\n\n- Maintainer: z\n" });
		expect(failed.stderr).toContain("the PR body has the decision, but its comment failed");
	});

	test("records a culprit", async () => {
		const found = ["--found", "reviewer", "--reviewer", "Codex", "--severity", "high", "--why", "lost rows"];
		const more = ["--replaces", "https://github.com/example/project/pull/2", "--incident", "i1"];
		const { code, stdout, body } = await run("Fix.", ["caused-by", "Example/Project#1", ...found, ...more]);
		const line =
			"- [example/project#1](https://github.com/example/project/pull/1) - lost rows (found by reviewer Codex; severity high; replaces https://github.com/example/project/pull/2; incident i1)\n";
		expect([code, stdout, body]).toEqual([0, line, `Fix.\n\n## Caused by\n\n${line}`]);
	});

	const why = ["--why", "x"];
	test.each([
		[["decide", "--by", "advisor", "--text", "x"]],
		[["decide", "--by", "agent"]],
		[["decide", "--text", "x"]],
		[["decide", "--by", "agent", "--text", "a\nb"]],
		[["decide", "--by", "afk", "--text", "x", "--comment"]],
		[["decide", "--by", "orchestrator", "--settle-afk", "--index", "1"]],
		[["decide", "--by", "agent", "--settle-afk", "--index", "1"]],
		[["decide", "--by", "agent", "--text", "x", "--index", "1"]],
		[["decide", "--settle", "1:0a1b2c3d", "--by", "agent"]],
		[["decide", "--settle", "1:0a1b2c3d", "--settle-afk"]],
		[["decide", "--settle", "1:0a1b2c3d", "--index", "1"]],
		[["decide", "--settle", "1"]],
		[["decide", "--settle", "0a1b2c3d"]],
		[["decide", "--settle", "0:0a1b2c3d"]],
		[["decide", "--settle="]],
		[["caused-by", "#1", "--found", "check", "--severity", "low", ...why]],
		[["caused-by", "a/b#1", "--found", "luck", "--severity", "low", ...why]],
		[["caused-by", "a/b#1", "--found", "check", "--severity", "mild", ...why]],
		[["caused-by", "a/b#1", "--found", "check", ...why]],
		[["caused-by", "a/b#1", "--found", "reviewer", "--severity", "low", ...why]],
		[["caused-by", "a/b#1", "--found", "check", "--reviewer", "Codex", "--severity", "low", ...why]],
		[["caused-by", "a/b#1", "--found", "check", "--severity", "low", "--replaces", "#4", ...why]],
		[["caused-by", "a/b#1", "--found", "check", "--severity", "low", "--incident", "a) b", ...why]],
		[["caused-by", "example/project#3", "--found", "check", "--severity", "low", ...why]],
	])("refuses %j as a usage error, writing nothing", async (args) => {
		expect(await run("Hi.", args)).toMatchObject({ code: 2, body: "Hi.", writes: 0 });
	});
});
