import { describe, expect, test } from "bun:test";

import type { GitHub } from "../packages/core/src/github/client";
import type { Repository } from "../packages/core/src/core";
import { bodyFindings, readActivity } from "../packages/core/src/github/online-review";
import { readSignals } from "../packages/core/src/github/signals";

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
				if (query.includes("query RequiredPosters("))
					return {
						repository: {
							object: {
								statusCheckRollup: {
									contexts: page(
										[{ __typename: "StatusContext", isRequired: true, creator: bot("rabbit") }],
										false,
									),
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
