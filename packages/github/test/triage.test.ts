import { expect, test } from "bun:test";
import type { Repository } from "@kixel-ai/quest-core/forge";
import type { GitHubReader } from "../src/client";
import { IssueBodyTooLarge, readIssueSnapshots, TRIAGE_BODY_LIMIT } from "../src/triage";

const repository: Repository = { owner: "acme", repo: "project" };

test("title-only issues are accepted and oversized bodies are refused during the snapshot read", async () => {
	const repositoryData = (body: unknown) => ({
		repository: {
			collaborators: { edges: [] },
			i1: {
				__typename: "Issue",
				number: 1,
				url: "https://github.com/acme/project/issues/1",
				title: "Title only",
				body,
				state: "OPEN",
				author: null,
				authorAssociation: "NONE",
				comments: { pageInfo: { hasNextPage: false }, nodes: [] },
			},
		},
	});
	const titleOnly = { graphql: async () => repositoryData("") } as unknown as GitHubReader;
	expect((await readIssueSnapshots(titleOnly, repository, [1]))[0]!.body).toBe("");
	const oversized = {
		graphql: async () => repositoryData("x".repeat(TRIAGE_BODY_LIMIT + 1)),
	} as unknown as GitHubReader;
	await expect(readIssueSnapshots(oversized, repository, [1])).rejects.toBeInstanceOf(IssueBodyTooLarge);
	let calls = 0;
	const refusedCollaborators = {
		graphql: async () => {
			if (calls++ === 0) throw new Error("collaborators forbidden");
			return repositoryData("");
		},
	} as unknown as GitHubReader;
	const fallback = await readIssueSnapshots(refusedCollaborators, repository, [1]);
	expect(calls).toBe(2);
	expect(fallback[0]!.authorAccess).toBe("unknown");
});

test("bot and human issue authors keep separate access identities", async () => {
	const base = (author: unknown) => ({
		__typename: "Issue",
		number: 1,
		url: "https://github.com/acme/project/issues/1",
		title: "Issue",
		body: "body",
		state: "OPEN",
		author,
		authorAssociation: "NONE",
		comments: { pageInfo: { hasNextPage: false }, nodes: [] },
	});
	const github = {
		graphql: async () => ({
			repository: {
				collaborators: { edges: [{ permission: "WRITE", node: { __typename: "User", login: "same" } }] },
				i1: base({ __typename: "User", login: "same" }),
				i2: { ...base({ __typename: "Bot", login: "same" }), number: 2 },
			},
		}),
	} as unknown as GitHubReader;
	const found = await readIssueSnapshots(github, repository, [1, 2]);
	expect(found.map((issue) => [issue.author, issue.authorAccess])).toEqual([
		["same", "write"],
		["same[bot]", "read"],
	]);
});
