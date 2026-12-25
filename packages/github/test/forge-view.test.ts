import { describe, expect, test } from "bun:test";
import { pullView as pullViewed } from "@kixel-ai/quest-core/forge";
import * as schema from "@kixel-ai/quest-protocol/schema";

import type { GitHub } from "../src/client";
import { pullView } from "../src/view";

describe("GitHub's view", () => {
	const HEAD = "h".repeat(40);
	const page = (nodes: object[]) => ({ pageInfo: { hasNextPage: false }, nodes });
	const asked: string[] = [];
	const github = {
		request: async (path: string) => {
			asked.push(path);
			return path.includes("/collaborators/maintainer/")
				? Response.json({ permission: "write" })
				: Response.json({ message: "Must have push access" }, { status: 403 });
		},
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
										author: { __typename: "User", login: "maintainer" },
										authorAssociation: "CONTRIBUTOR",
										body: "Why?",
										createdAt: "2026-11-10T18:00:00Z",
										url: "https://github.com/acme/proj/pull/1#issuecomment-1",
									},
									// A member whose access the token cannot read.
									{
										author: { __typename: "User", login: "member" },
										authorAssociation: "MEMBER",
										body: "Hm.",
										createdAt: "2026-11-10T19:00:00Z",
										url: "https://github.com/acme/proj/pull/1#issuecomment-2",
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
											{
												author: { __typename: "User", login: "maintainer" },
												authorAssociation: "CONTRIBUTOR",
												body: "Fixed.",
												createdAt: "2026-11-10T18:30:00Z",
												url: "https://github.com/acme/proj/pull/1#discussion_r2",
											},
										]),
									},
								]),
							},
						},
					},
	} as unknown as GitHub;

	test("reads the PR, its submitted reviews, and its threads as gh pr view shows them", async () => {
		const view = await pullView(github, { owner: "acme", repo: "proj", number: 1 });
		// What `quest schema pr view` describes.
		expect(schema.parse(pullViewed, view, "view")).toEqual(view);
		expect(view).toEqual({
			url: "https://github.com/acme/proj/pull/1",
			title: "Fix",
			author: "-",
			access: "non-writer",
			state: "merged",
			draft: false,
			body: "Body.",
			comments: [
				{
					author: "maintainer",
					access: "write",
					body: "Why?",
					createdAt: "2026-11-10T18:00:00Z",
					url: "https://github.com/acme/proj/pull/1#issuecomment-1",
				},
				{
					author: "member",
					access: "non-writer",
					body: "Hm.",
					createdAt: "2026-11-10T19:00:00Z",
					url: "https://github.com/acme/proj/pull/1#issuecomment-2",
				},
			],
			reviews: [
				{
					reviewer: "pullfrog",
					access: "non-writer",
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
							access: "non-writer",
							body: "Off by one.",
							createdAt: "2026-11-10T17:30:00Z",
							url: "https://github.com/acme/proj/pull/1#discussion_r1",
						},
						{
							author: "maintainer",
							access: "write",
							body: "Fixed.",
							createdAt: "2026-11-10T18:30:00Z",
							url: "https://github.com/acme/proj/pull/1#discussion_r2",
						},
					],
				},
			],
		});
		// Each person's access is read once, however many posts they wrote.
		expect(asked).toEqual([
			"/repos/acme/proj/collaborators/maintainer/permission",
			"/repos/acme/proj/collaborators/member/permission",
		]);
	});
});
