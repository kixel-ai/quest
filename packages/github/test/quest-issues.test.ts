import { expect, test } from "bun:test";
import { GitHubReader, type ObjectValue } from "../src/client";
import { questIssues } from "../src/quest-issues";

const url = (number: number) => `https://github.com/o/r/pull/${number}`;
const pull = (number: number, state: string) => ({ __typename: "PullRequest", url: url(number), state });
const mention = (source: ObjectValue | null) => ({ __typename: "CrossReferencedEvent", source });
const issue = (number: number, nodes: ObjectValue[], hasPreviousPage = false) => ({
	number,
	url: `https://github.com/o/r/issues/${number}`,
	title: `Issue ${number}`,
	timelineItems: { pageInfo: { hasPreviousPage }, nodes },
});

test("questIssues reads every page and tells each link's state apart", async () => {
	const pages: ObjectValue[] = [
		{
			pageInfo: { hasNextPage: true, endCursor: "next" },
			nodes: [
				issue(9, [
					mention(pull(1, "MERGED")),
					{ __typename: "ClosedEvent", closer: pull(1, "MERGED") },
					{ __typename: "ReopenedEvent", createdAt: "2026-12-01T00:00:00Z" },
					{ __typename: "ConnectedEvent", subject: pull(2, "CLOSED") },
					mention(pull(3, "OPEN")),
				]),
			],
		},
		{
			pageInfo: { hasNextPage: false, endCursor: null },
			nodes: [
				issue(4, [
					{ __typename: "TransferredEvent", fromRepository: { nameWithOwner: "o/old" } },
					{ __typename: "TransferredEvent", fromRepository: null },
					mention(null),
				]),
				// A linked issue, a person's close, and a closing commit say nothing of a PR.
				issue(5, [
					mention({ __typename: "Issue" }),
					{ __typename: "ClosedEvent", closer: null },
					{ __typename: "ClosedEvent", closer: { __typename: "Commit" } },
				]),
				issue(6, [mention(pull(1, "MERGED"))], true),
			],
		},
	];
	const cursors: unknown[] = [];
	const reader = new GitHubReader({
		fetch: (async (_: string | URL, init?: RequestInit) => {
			const { variables } = JSON.parse(String(init?.body)) as { variables: ObjectValue };
			cursors.push(variables.after);
			return Response.json({ data: { repository: { issues: pages[cursors.length - 1] } } });
		}) as typeof globalThis.fetch,
		now: () => 0,
		sleep: async () => undefined,
		readToken: "token",
		warn: () => undefined,
		quota: "fail",
	});
	const found = await questIssues(reader, { owner: "o", repo: "r" });
	expect(cursors).toEqual([null, "next"]);
	expect(found.map(({ number, links }) => [number, links.map(({ kind, detail }) => `${kind} ${detail}`)])).toEqual([
		[
			4,
			[
				"transferred from o/old",
				"transferred from a repository GitHub does not show",
				"unverified it has a link GitHub does not show",
			],
		],
		[5, ["unverified it links no PR"]],
		[6, ["unverified GitHub lists only its last 100 links", `pr-merged ${url(1)}`]],
		[9, [`pr-merged ${url(1)}`, "reopened 2026-12-01T00:00:00Z", `pr-closed ${url(2)}`, `pr-open ${url(3)}`]],
	]);
});
