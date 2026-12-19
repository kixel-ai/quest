import { describe, expect, test } from "bun:test";

import { WaitTimeout } from "../packages/cli/src/wait";
import { type GitHubReadDependencies } from "../packages/core/src/github/client";
import { GitHubForge } from "../packages/core/src/github/forge";
import * as wait from "./wait-fakes";

/** A fake GitHub holding open PRs and a merged one, as the claim reads list them. */
function claimsGitHub(): GitHubReadDependencies {
	const pull = (number: number, ref: string, extra: Record<string, unknown> = {}) => ({
		number,
		url: `https://github.com/example/project/pull/${number}`,
		headRefName: ref,
		headRefOid: "c".repeat(40),
		headRepository: { nameWithOwner: "example/project" },
		baseRefName: "main",
		isDraft: true,
		createdAt: `2026-10-0${number}T00:00:00Z`,
		updatedAt: `2026-10-0${number}T01:00:00Z`,
		body: number === 2 ? "## Waiting\n\n- Maintainer: pick" : "",
		...extra,
	});
	const open = [pull(1, "quest/m0/one"), pull(2, "quest/m0/two"), pull(3, "feature", { isDraft: false, body: "" })];
	const merged = [
		pull(4, "quest/m0/done", {
			headRefOid: "d".repeat(40),
			state: "MERGED",
			mergeCommit: { oid: "e".repeat(40) },
		}),
	];
	return {
		readToken: "test-token",
		quota: "fail",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname === "/repos/example/project") return Response.json({ default_branch: "main" });
			if (url.pathname !== "/graphql") throw Error(url.pathname);
			const {
				variables: { branch },
			} = JSON.parse(String(init?.body));
			const nodes = branch === undefined ? open : merged.filter((row) => row.headRefName === branch);
			return Response.json({
				data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } },
			});
		},
	};
}

describe("wait deadlines and arguments", () => {
	test("a rate-limited viewer read on GitHub gives up at the wait's timeout", async () => {
		const fixture = wait.setup([wait.pull(), wait.response([wait.pushed()]), wait.response([])], [wait.A], {
			viewer: wait.response(
				{ message: "API rate limit exceeded" },
				{
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": String(Date.parse("2026-10-07T13:10:00Z") / 1000),
				},
				403,
			),
		});
		const error = await wait.waitOn(wait.pr, { timeout: 60 }, fixture.deps).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(WaitTimeout);
		expect(fixture.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(60_000);
	});

	test("a viewer read that failed is read again, not kept", async () => {
		let viewers = 0;
		const github: GitHubReadDependencies = {
			...claimsGitHub(),
			fetch: async () =>
				++viewers === 1
					? Response.json({ message: "Bad gateway" }, { status: 400 })
					: Response.json({ data: { viewer: { login: "kixelated" } } }),
		};
		const forge = new GitHubForge(github);
		await expect(forge.viewer()).rejects.toThrow("Bad gateway");
		expect(await forge.viewer()).toBe("kixelated");
		expect(await forge.viewer()).toBe("kixelated");
		expect(viewers).toBe(2);
	});
});
