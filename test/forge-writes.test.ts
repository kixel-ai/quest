// Where a PR lives, which only GitHub hosts, the wire the forge writes travel in, and GitHub's writes.
import { execFileSync } from "node:child_process";

import { describe, expect, test } from "bun:test";

import { InputError, forgeJson, parseForgeAnswer, parseForgeRequest } from "../packages/core/src/core";
import { upstream } from "../packages/cli/src/claims";
import { originRepository, pullRequest } from "../packages/cli/src/github";
import { main } from "../packages/cli/src/main";
import { GitHubWrites } from "../packages/cli/src/writes";
import type { GitHubDependencies } from "../packages/core/src/github/client";
import { HEAD, KIXEL, REPOSITORY } from "./kixel-fakes";
import { tempDir } from "./fixture";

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
		const out = { stdout: () => undefined, stderr: (text: string) => void (stderr += text) };
		expect(await main(["--root", work, "pr", "list"], out)).toBe(2);
		expect(stderr).toContain("origin does not name a github.com repository");
		stderr = "";
		expect(await main(["status", `${KIXEL}/example/project/pull/12`], out)).toBe(2);
		expect(stderr).toContain("expected a GitHub pull request URL");
	});
});

describe("the write wire", () => {
	const pull = { ...REPOSITORY, number: 3 };

	test("requests round-trip, and their parsers refuse what Kixel Quest would", () => {
		const opening = {
			repository: REPOSITORY,
			head: REPOSITORY,
			branch: "quest/m0/one",
			base: "main",
			title: "One",
			body: "",
			draft: true,
		};
		for (const [call, request] of [
			["open", { opening }],
			["edit", { pull, title: null, body: "x" }],
			["comment", { pull, body: "x", thread: null }],
			["hold", { pull, token: null }],
			["pick", { pull, head: HEAD }],
		] as const)
			expect(parseForgeRequest(call, JSON.parse(forgeJson(request)))).toEqual(request);
		expect(() => parseForgeRequest("pick", { pull, head: "abc" })).toThrow("a full commit SHA");
		expect(() => parseForgeRequest("release", { pull, token: "" })).toThrow("a name");
		expect(() => parseForgeRequest("open", { opening: { ...opening, title: "" } })).toThrow("a name");
		expect(() => parseForgeRequest("resolve", { pull, thread: "t", extra: 1 })).toThrow("no such field");
	});

	test("answers parse strictly", () => {
		const hold = { label: "quest:active", token: "hold-1" };
		expect(parseForgeAnswer("ready", { value: null, asOf: null }).value).toBeNull();
		expect(parseForgeAnswer("ready", { value: hold, asOf: null }).value).toEqual(hold);
		expect(() => parseForgeAnswer("close", { value: {}, asOf: null })).toThrow("expected null");
		expect(() => parseForgeAnswer("hold", { value: { label: "quest:active" }, asOf: null })).toThrow(
			"answer.value.token",
		);
	});
});

describe("GitHub's writes", () => {
	/** A GitHub answering `graphql` by the mutation or query it names, recording each request. */
	function github(node: unknown) {
		const requests: { path: string; body: any }[] = [];
		const deps: GitHubDependencies = {
			fetch: async (input, init) => {
				const url = new URL(String(input));
				const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
				requests.push({ path: `${init?.method ?? "GET"} ${url.pathname}`, body });
				if (url.pathname === "/graphql") {
					const query = String(body.query);
					if (query.includes("node(id")) return Response.json({ data: { node } });
					if (query.includes("addPullRequestReviewThreadReply"))
						return Response.json({
							data: { addPullRequestReviewThreadReply: { comment: { url: "https://github.com/c/1" } } },
						});
					return Response.json({ data: { resolveReviewThread: { thread: { id: "T" } } } });
				}
				// The client lists the comments already there, to tell its own from a repeat's.
				if (url.pathname.endsWith("/comments") && init?.method === undefined) return Response.json([]);
				if (url.pathname.endsWith("/comments"))
					return Response.json({ html_url: "https://github.com/example/project/pull/3#issuecomment-1" });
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
		expect(requests.map(({ path }) => path)).toEqual([
			"GET /repos/example/project/issues/3/comments",
			"POST /repos/example/project/issues/3/comments",
			"POST /graphql",
			"POST /graphql",
			"POST /graphql",
			"POST /graphql",
			"PATCH /repos/example/project/pulls/3",
		]);
		expect(requests.at(-1)!.body).toEqual({ body: "New" });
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
