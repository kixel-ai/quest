import { describe, expect, test } from "bun:test";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { points } from "@kixel-ai/quest-test-support/points";
import { type GitHub, GitHubReader } from "../src/client";
import { openPullFiles } from "../src/files";
import { bodyFindings, readActivity } from "../src/online-review";
import { readSignals } from "../src/signals";
import { pullRequestStatus, pullRequestStatuses } from "../src/status";

const HEAD = "h".repeat(40);
const bot = (login: string) => ({ __typename: "Bot", login });
const review = (id: string, author: object, body: string, at: string, commit = HEAD) => ({
	id,
	url: `https://github.com/acme/proj/pull/1#pullrequestreview-${id}`,
	author,
	body,
	submittedAt: at,
	commit: { oid: commit },
});
describe("bodyFindings", () => {
	test("two findings that share a title in one body stay two", () => {
		expect(bodyFindings("[P1] Guard null (GET)\n[P2] Guard null (POST)").map((finding) => finding.key)).toEqual([
			"guard null",
			"guard null #2",
		]);
	});

	test("reads bracketed and dashed markers, keyed by title", () => {
		const body = [
			"Automated review by review (OpenAI)",
			"",
			"[P2] Keep `sampling` when unavailable — rs/a.rs:138. Long text.",
			"P3 — src/b.ts:10–12: preserve output. More.",
			"- [P1] Restore the hierarchy (quest/x.md:4)",
			"The previous P2 is fixed.",
			"P2 is a prose word here.",
		].join("\n");
		expect(bodyFindings(body).map((finding) => finding.key)).toEqual([
			"keep sampling when unavailable",
			"src/b.ts:10–12",
			"restore the hierarchy",
		]);
	});
});

test("a head pushed while later pages are read marks the read moved, which fails a signal read", async () => {
	const page = (nodes: object[], next: boolean) => ({
		pageInfo: { hasNextPage: next, endCursor: next ? "1" : null },
		nodes,
	});
	const client = (moved: boolean) =>
		({
			graphql: async (query: string) => {
				// The reviewer posts a check the base requires, so its findings hold.
				if (query.includes("query RequiredPostersBatch("))
					return {
						repository: {
							c0: {
								statusCheckRollup: {
									contexts: page([{ __typename: "StatusContext", isRequired: true, creator: bot("rabbit") }], false),
								},
							},
						},
					};
				if (query.includes("$reviews"))
					return {
						repository: {
							pullRequest: {
								headRefOid: moved ? "m".repeat(40) : HEAD,
								reviews: page([review("r2", bot("rabbit"), "[P1] New", "2026-11-10T17:06:00Z")], false),
							},
						},
					};
				return {
					repository: {
						p1: {
							headRefOid: HEAD,
							commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-11-10T17:00:00Z" } }] },
							reviews: page([review("r1", bot("rabbit"), "Ok.", "2026-11-10T17:05:00Z")], true),
							reviewThreads: page([], false),
							comments: page([], false),
						},
					},
				};
			},
		}) as unknown as GitHub;
	const repository = { owner: "acme", repo: "proj" } as Repository;
	const still = (await readActivity(client(false), repository, [1])).get(1)!;
	expect([still.reviews.length, still.moved]).toEqual([2, undefined]);
	expect((await readActivity(client(true), repository, [1])).get(1)!.moved).toBe(true);
	await expect(readSignals(client(true), repository, [1])).rejects.toThrow("head of PR #1 changed while it was read");
	expect((await readSignals(client(false), repository, [1])).get(1)!.signals.map((signal) => signal.text)).toEqual([
		"new",
	]);
});

test("readSignals batches requiredPosters across 10 PRs into 1 GraphQL point", async () => {
	const page = (nodes: object[], next = false) => ({
		pageInfo: { hasNextPage: next, endCursor: next ? "next" : null },
		nodes,
	});
	const queries: { query: string; variables: Record<string, unknown> }[] = [];
	const client = {
		graphql: async (query: string, variables: Record<string, unknown>) => {
			queries.push({ query, variables });
			if (query.includes("query RequiredPostersBatch(")) {
				const entries: Record<string, unknown> = {};
				for (const match of query.matchAll(/\b(c\d+): object\(oid: \$o(\d+)\)/g)) {
					const alias = match[1]!;
					const index = match[2]!;
					const number = variables[`n${index}`];
					// PR #1 requires rabbit[bot], PR #2..#10 do not.
					entries[alias] = {
						statusCheckRollup: {
							contexts: page(
								number === 1
									? [{ __typename: "StatusContext", isRequired: true, creator: bot("rabbit") }]
									: [{ __typename: "StatusContext", isRequired: false, creator: bot("rabbit") }],
							),
						},
					};
				}
				return { repository: entries };
			}
			const numbers = [...query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)].map((m) => Number(m[1]));
			return {
				repository: Object.fromEntries(
					numbers.map((n) => [
						`p${n}`,
						{
							headRefOid: HEAD,
							commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-11-10T17:00:00Z" } }] },
							reviews: page([review(`r${n}`, bot("rabbit"), `[P1] Issue ${n}`, "2026-11-10T17:05:00Z")]),
							reviewThreads: page([]),
							comments: page([]),
						},
					]),
				),
			};
		},
	} as unknown as GitHub;
	const repository = { owner: "acme", repo: "proj" } as Repository;
	const result = await readSignals(client, repository, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	expect(queries).toHaveLength(2);
	expect(queries[0]!.query).toContain("reviewThreads(first: 10)");
	expect(points(JSON.stringify(queries[0]))).toBe(1);
	expect(points(JSON.stringify(queries[1]))).toBe(1);
	expect(result.get(1)!.signals).toHaveLength(1);
	expect(result.get(2)!.signals).toHaveLength(0);
});

test("readActivity uses 100-thread pages for single-PR reads and follow-up pages at 1 GraphQL point", async () => {
	const page = (nodes: object[], next = false) => ({
		pageInfo: { hasNextPage: next, endCursor: next ? "c1" : null },
		nodes,
	});
	const queries: { query: string; variables: Record<string, unknown> }[] = [];
	const client = {
		graphql: async (query: string, variables: Record<string, unknown>) => {
			queries.push({ query, variables });
			if (query.includes("$reviewThreads")) {
				return {
					repository: {
						pullRequest: {
							headRefOid: HEAD,
							reviewThreads: page([]),
						},
					},
				};
			}
			const numbers = [...query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)].map((m) => Number(m[1]));
			return {
				repository: Object.fromEntries(
					numbers.map((n) => [
						`p${n}`,
						{
							headRefOid: HEAD,
							commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-11-10T17:00:00Z" } }] },
							reviews: page([]),
							reviewThreads: page([], n === 1),
							comments: page([]),
						},
					]),
				),
			};
		},
	} as unknown as GitHub;
	const repository = { owner: "acme", repo: "proj" } as Repository;
	await readActivity(client, repository, [1]);
	expect(queries).toHaveLength(2);
	expect(queries[0]!.query).toContain("reviewThreads(first: 100)");
	expect(points(JSON.stringify(queries[0]))).toBe(1);
	expect(queries[1]!.query).toContain("reviewThreads(first: 100, after: $reviewThreads)");
	expect(points(JSON.stringify(queries[1]))).toBe(1);

	queries.length = 0;
	await readActivity(client, repository, [1, 2]);
	expect(queries).toHaveLength(2);
	expect(queries[0]!.query).toContain("reviewThreads(first: 10)");
	expect(points(JSON.stringify(queries[0]))).toBe(1);
	expect(queries[1]!.query).toContain("reviewThreads(first: 100, after: $reviewThreads)");
	expect(points(JSON.stringify(queries[1]))).toBe(1);
});

test("a head pushed while a long thread's later comments are read marks the read moved", async () => {
	const read = async (moved: boolean) => {
		const client = {
			graphql: async (query: string) =>
				query.includes("PullRequestReviewThread")
					? {
							node: {
								pullRequest: { headRefOid: moved ? "m".repeat(40) : HEAD },
								comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: "Later." }] },
							},
						}
					: {
							repository: {
								p1: {
									headRefOid: HEAD,
									commits: {
										nodes: [{ commit: { oid: HEAD, committedDate: "2026-11-10T17:00:00Z" } }],
									},
									reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
									reviewThreads: {
										pageInfo: { hasNextPage: false },
										nodes: [
											{
												id: "t1",
												comments: {
													pageInfo: { hasNextPage: true, endCursor: "1" },
													nodes: [{ body: "First." }],
												},
											},
										],
									},
									comments: { pageInfo: { hasNextPage: false }, nodes: [] },
								},
							},
						},
		} as unknown as GitHub;
		return (await readActivity(client, { owner: "acme", repo: "proj" } as Repository, [1])).get(1)!.moved;
	};
	expect(await read(false)).toBeUndefined();
	expect(await read(true)).toBe(true);
});

test("OpenFiles and PullStates stay within bounded GraphQL point budgets", async () => {
	const repository = { owner: "acme", repo: "proj" } as Repository;
	const seen: { op: string; cost: number }[] = [];
	const record = (body: string) => {
		const { query } = JSON.parse(body) as { query: string };
		const op = /^\s*query\s+(\w+)/.exec(query)?.[1] ?? "anon";
		seen.push({ op, cost: points(body) });
		return op;
	};
	const reader = new GitHubReader({
		readToken: "token",
		quota: "fail",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (_input, init) => {
			record(String(init?.body));
			return Response.json({
				data: {
					repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
				},
			});
		},
	});
	expect(await openPullFiles(reader, repository)).toEqual([]);
	expect(seen).toEqual([{ op: "OpenFiles", cost: 1 }]);

	const batchSeen: { op: string; cost: number; query: string }[] = [];
	const pulls = Array.from({ length: 10 }, (_, i) => ({ ...repository, number: i + 1 }));
	const capture = (into: { op: string; cost: number; query: string }[]) => ({
		readToken: "token",
		quota: "fail" as const,
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (_input: string | URL | Request, init?: RequestInit) => {
			const body = String(init?.body);
			const { query } = JSON.parse(body) as { query: string };
			const op = /^\s*query\s+(\w+)/.exec(query)?.[1] ?? "anon";
			into.push({ op, cost: points(body), query });
			return Response.json({ data: { repository: null } });
		},
	});
	await expect(pullRequestStatuses(pulls, capture(batchSeen))).rejects.toThrow("cannot read acme/proj");
	expect(batchSeen.map(({ op, cost }) => ({ op, cost }))).toEqual([{ op: "PullStates", cost: 3 }]);
	expect(batchSeen[0]!.query).toContain("reviews(first: 10)");
	expect(batchSeen[0]!.query).toContain("reviewThreads(first: 10)");
	expect(batchSeen[0]!.query).toContain("labels(first: 100)");
	expect(batchSeen[0]!.query).toContain("timelineItems(last: 100, itemTypes: [LABELED_EVENT])");
	expect(batchSeen[0]!.query).toContain("claim: commits(first: 1)");

	const singleBatchSeen: { op: string; cost: number; query: string }[] = [];
	await expect(pullRequestStatuses([pulls[0]!], capture(singleBatchSeen))).rejects.toThrow("cannot read acme/proj");
	expect(singleBatchSeen.map(({ op, cost }) => ({ op, cost }))).toEqual([{ op: "PullStates", cost: 1 }]);
	expect(singleBatchSeen[0]!.query).toContain("reviews(first: 40)");
	expect(singleBatchSeen[0]!.query).toContain("reviewThreads(first: 40)");

	const singlePagedSeen: { op: string; cost: number; query: string }[] = [];
	await expect(pullRequestStatus(pulls[0]!, capture(singlePagedSeen))).rejects.toThrow("cannot read acme/proj");
	expect(singlePagedSeen.map(({ op, cost }) => ({ op, cost }))).toEqual([{ op: "anon", cost: 1 }]);
	expect(singlePagedSeen[0]!.query).toContain("reviews(first: 40, after: $reviews)");
	expect(singlePagedSeen[0]!.query).toContain("reviewThreads(first: 40, after: $threads)");
});
