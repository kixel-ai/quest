// Where a PR lives, which only GitHub hosts, and GitHub's writes.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { main } from "../packages/cli/src/main";
import { upstream } from "../packages/cli/src/pr/claims";
import { originRepository, pullRequest } from "../packages/cli/src/pr/github";
import { GitHubWrites } from "../packages/cli/src/pr/writes";
import { InputError } from "../packages/core/src";
import type { GitHubDependencies } from "../packages/github/src/client";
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
		expect(pullRequest("https://github.com/example/project/pull/12", ".")).toEqual({ ...REPOSITORY, number: 12 });
		for (const url of [`${KIXEL}/example/project/pull/12`, "https://kixel.quest/example/project/12"])
			expect(() => pullRequest(url, ".")).toThrow(InputError);
	});

	test("a number names a PR on GitHub's origin alone", () => {
		expect(pullRequest("7", checkout("https://github.com/example/project.git"))).toEqual({
			...REPOSITORY,
			number: 7,
		});
		const work = checkout(`${KIXEL}/example/project.git`);
		expect(() => pullRequest("7", work)).toThrow("origin does not name a github.com repository");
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
		expect((await upstream(work, remote, { github, forge: github, warn: () => undefined })).github).toBeNull();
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
