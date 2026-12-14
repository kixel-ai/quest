import { describe, expect, test } from "bun:test";

import { type PullView, forgeJson, parseForgeAnswer, parseForgeRequest } from "../packages/core/src/core";
import type { GitHub } from "../packages/core/src/github/client";
import { pullView } from "../packages/core/src/github/view";
import { REPOSITORY } from "./kixel-fakes";
describe("the view wire", () => {
	const pull = { ...REPOSITORY, number: 3 };
	const view: PullView = {
		url: "u",
		title: "T",
		author: "a",
		state: "merged",
		draft: false,
		body: "",
		comments: [{ author: "a", body: "", createdAt: "2026-11-17T00:00:00Z", url: "c" }],
		reviews: [
			{ reviewer: "r", state: "approved", body: "", commit: null, submittedAt: "2026-11-17T00:00:00Z", url: "v" },
		],
		threads: [{ id: "t", path: "p", line: null, outdated: true, resolved: false, comments: [] }],
	};

	test("round-trips, and refuses what Kixel Quest would", () => {
		expect(parseForgeRequest("view", JSON.parse(forgeJson({ pull })))).toEqual({ pull });
		expect(() => parseForgeRequest("view", { pull, labels: [] })).toThrow("no such field");
		expect(parseForgeAnswer("view", JSON.parse(forgeJson({ value: view, asOf: null }))).value).toEqual(view);
		expect(() => parseForgeAnswer("view", { value: { ...view, state: "draft" }, asOf: null })).toThrow(
			"answer.value.state",
		);
		expect(() =>
			parseForgeAnswer("view", { value: { ...view, threads: [{ ...view.threads[0], line: -1 }] }, asOf: null }),
		).toThrow("answer.value.threads[0].line");
	});
});

describe("GitHub's view", () => {
	const HEAD = "h".repeat(40);
	const page = (nodes: object[]) => ({ pageInfo: { hasNextPage: false }, nodes });
	const github = {
		graphql: async (query: string) =>
			query.includes("isDraft")
				? {
						repository: {
							pullRequest: {
								url: "https://github.com/acme/proj/pull/1",
								title: "Fix",
								body: "Body.",
								state: "MERGED",
								isDraft: false,
								author: null,
							},
						},
					}
				: {
						repository: {
							p1: {
								headRefOid: HEAD,
								commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-11-10T17:00:00Z" } }] },
								comments: page([
									{
										author: { login: "maintainer" },
										body: "Why?",
										createdAt: "2026-11-10T18:00:00Z",
										url: "https://github.com/acme/proj/pull/1#issuecomment-1",
									},
								]),
								reviews: page([
									{
										url: "https://github.com/acme/proj/pull/1#pullrequestreview-1",
										state: "CHANGES_REQUESTED",
										author: { __typename: "Bot", login: "pullfrog" },
										body: "",
										submittedAt: "2026-11-10T17:30:00Z",
										commit: { oid: HEAD },
									},
									// The viewer's own unsubmitted review.
									{
										url: "x",
										state: "PENDING",
										author: { login: "me" },
										body: "",
										submittedAt: null,
										commit: null,
									},
								]),
								reviewThreads: page([
									{
										id: "PRRT_1",
										isResolved: false,
										isOutdated: true,
										path: "src/a.ts",
										line: null,
										originalLine: 12,
										comments: page([
											{
												author: { __typename: "Bot", login: "pullfrog" },
												body: "Off by one.",
												createdAt: "2026-11-10T17:30:00Z",
												url: "https://github.com/acme/proj/pull/1#discussion_r1",
											},
										]),
									},
								]),
							},
						},
					},
	} as unknown as GitHub;

	test("reads the PR, its submitted reviews, and its threads as gh pr view shows them", async () => {
		expect(await pullView(github, { owner: "acme", repo: "proj", number: 1 })).toEqual({
			url: "https://github.com/acme/proj/pull/1",
			title: "Fix",
			author: "-",
			state: "merged",
			draft: false,
			body: "Body.",
			comments: [
				{
					author: "maintainer",
					body: "Why?",
					createdAt: "2026-11-10T18:00:00Z",
					url: "https://github.com/acme/proj/pull/1#issuecomment-1",
				},
			],
			reviews: [
				{
					reviewer: "pullfrog",
					state: "changes_requested",
					body: "",
					commit: HEAD,
					submittedAt: "2026-11-10T17:30:00Z",
					url: "https://github.com/acme/proj/pull/1#pullrequestreview-1",
				},
			],
			threads: [
				{
					id: "PRRT_1",
					path: "src/a.ts",
					line: 12,
					outdated: true,
					resolved: false,
					comments: [
						{
							author: "pullfrog",
							body: "Off by one.",
							createdAt: "2026-11-10T17:30:00Z",
							url: "https://github.com/acme/proj/pull/1#discussion_r1",
						},
					],
				},
			],
		});
	});
});
