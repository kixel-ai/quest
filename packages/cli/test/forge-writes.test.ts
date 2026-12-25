// Where a PR lives, which only GitHub hosts, and GitHub's writes.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { InputError } from "@kixel-ai/quest-core/forge";
import type { GitHubDependencies } from "@kixel-ai/quest-github/client";
import { resolvePulls, upstream } from "@kixel-ai/quest-local/pr/claims";
import { originRepository, parsePull } from "@kixel-ai/quest-local/pr/github";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { main } from "../src/main";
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
		expect(await main(["status", `${KIXEL}/example/project/pull/12`], out)).toBe(2);
		expect(stderr).toContain("expected a GitHub pull request URL");
	});
});

describe("GitHub's writes", () => {
	/** A GitHub answering `graphql` by the mutation or query it names, recording each request. */
	function github(node: unknown, lost = false) {
		// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
		const requests: { path: string; body: any }[] = [];
		const deps: GitHubDependencies = {
			fetch: async (input, init) => {
				const url = new URL(String(input));
				const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
				requests.push({ path: `${init?.method ?? "GET"} ${url.pathname}`, body });
				if (url.pathname === "/graphql") {
					const query = String(body.query);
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
					if (lost && query.startsWith("mutation")) return new Response("", { status: 502 });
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
		return { writes: new GitHubWrites(deps, async () => []), requests };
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
		expect(requests.every(({ path }) => path === "POST /graphql")).toBe(true);
		const mutations = requests.filter((r) => r.body.query.startsWith("mutation"));
		expect(mutations.map((r) => r.body.variables)).toEqual([
			{ id: "PR", body: "Hi" },
			{ id: "T", body: "Fixed" },
			{ id: "T" },
			{ id: "PR", body: "New" },
			{ id: "PR" },
		]);
		expect(mutations.at(-1)!.body.query).toContain("closePullRequest");
	});
	test("confirms dropped comment, edit and close replies without writing twice", async () => {
		const { writes, requests } = github({ title: "New", body: "", closed: true }, true);
		expect(await writes.comment(pull(), { body: "Hi", thread: null })).toEndWith("#issuecomment-1");
		await writes.edit(pull(), { title: "New", body: "" });
		await writes.close(pull());
		expect(requests.filter((r) => r.body.query.startsWith("mutation"))).toHaveLength(3);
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

	function pull() {
		return { ...REPOSITORY, number: 3 };
	}
});

describe("quest pr decide and caused-by", () => {
	const URL_ = "https://github.com/example/project/pull/3";

	/** Run `quest pr <args>` on PR 3 with `body`, returning what it printed, the body it left, and its comments. */
	async function run(body: string, args: string[], { commentFails = false, races = [] as string[] } = {}) {
		const comments: string[] = [];
		let writes = 0;
		const edits = [body];
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", (async (_: unknown, init?: RequestInit) => {
			const { query, variables } = JSON.parse(String(init?.body));
			if (query.includes("BodyTarget"))
				return Response.json({ data: { repository: { pullRequest: { id: "PR", body } } } });
			if (query.includes("WriteTarget")) return Response.json({ data: { repository: { pullRequest: { id: "PR" } } } });
			if (query.includes("updatePullRequest")) {
				writes++;
				// Each race is another session's edit of the body as it stands, just before this write.
				const race = races.shift();
				if (race !== undefined) edits.unshift(body + race);
				body = variables.body;
				edits.unshift(body);
				const userContentEdits = { nodes: edits.map((diff) => ({ diff })) };
				return Response.json({ data: { updatePullRequest: { pullRequest: { userContentEdits } } } });
			}
			if (query.includes("addComment(")) {
				if (commentFails) return Response.json({ errors: [{ type: "FORBIDDEN", message: "locked" }] });
				comments.push(variables.body);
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
		[["decide", "--by", "agent", "--settle-afk", "--index", "1"]],
		[["decide", "--by", "agent", "--text", "x", "--index", "1"]],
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
