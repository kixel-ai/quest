import { expect, test } from "bun:test";
import type { Repository } from "@kixel-ai/quest-core/forge";
import type { GitHubReader } from "../src/client";
import { IssueBodyTooLarge, readIssueSnapshots, TRIAGE_BODY_LIMIT } from "../src/triage";

const repository: Repository = { owner: "acme", repo: "project" };

test("title-only issues are accepted and oversized bodies are refused during the snapshot read", async () => {
	const repositoryData = (body: unknown) => ({
		repository: {
			collaborators: { pageInfo: { hasNextPage: false }, edges: [] },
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
				collaborators: {
					pageInfo: { hasNextPage: false },
					edges: [{ permission: "WRITE", node: { __typename: "User", login: "same" } }],
				},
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

const human = (login: string) => ({ __typename: "User", login });
const issue = {
	__typename: "Issue",
	number: 1,
	url: "https://github.com/acme/project/issues/1",
	title: "Issue",
	body: "",
	state: "OPEN",
	author: human("owner"),
	authorAssociation: "OWNER",
	comments: {
		pageInfo: { hasNextPage: false },
		nodes: [human("owner"), { __typename: "Bot", login: "owner" }, human("writer")].map((author, i) => ({
			author,
			authorAssociation: i === 2 ? "MEMBER" : "OWNER",
			body: "text",
			createdAt: "now",
			url: `comment-${i}`,
		})),
	},
};

test("a read token still distinguishes owner comments from bots and unverified members", async () => {
	const queries: string[] = [];
	const github = {
		graphql: async (query: string) => {
			queries.push(query);
			if (query.includes("collaborators(")) throw new Error("forbidden");
			return { repository: { i1: issue } };
		},
	} as unknown as GitHubReader;
	const [result] = await readIssueSnapshots(github, repository, [1]);
	expect(queries).toHaveLength(2);
	expect(queries[1]).not.toContain("$after");
	expect(queries[1]).toMatch(/comments\(first: 100\).*authorAssociation/);
	expect(result!.authorAccess).toBe("write");
	expect(result!.comments.map(({ authorAccess }) => authorAccess)).toEqual(["write", "read", "unknown"]);
});

test("triage includes collaborators past the first 100 without fetching issue bodies again", async () => {
	const edge = (name: string) => ({ permission: "WRITE", node: human(name) });
	const github = {
		graphql: async (query: string, variables: Record<string, unknown>) => {
			if (variables.after === "page1") {
				expect(query).not.toContain("issue(");
				return { repository: { collaborators: { pageInfo: { hasNextPage: false }, edges: [edge("Writer")] } } };
			}
			return {
				repository: {
					i1: { ...issue, author: human("writer"), authorAssociation: "MEMBER" },
					collaborators: {
						pageInfo: { hasNextPage: true, endCursor: "page1" },
						edges: Array.from({ length: 100 }, (_, i) => edge(`user${i}`)),
					},
				},
			};
		},
	} as unknown as GitHubReader;
	const [result] = await readIssueSnapshots(github, repository, [1]);
	expect(result!.authorAccess).toBe("write");
	expect(result!.comments.map(({ authorAccess }) => authorAccess)).toEqual(["write", "read", "write"]);
});
