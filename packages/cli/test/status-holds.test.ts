// The holds `quest pr status` reports, alone and in a batch.

import { describe, expect, test } from "bun:test";
import type { HoldEnds } from "@kixel-ai/quest-core/hold";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import { A, B, page, pr, pull, RISK_ID, reviewStatus, setup, URL_ } from "@kixel-ai/quest-github/test/status-fakes";
import { statusLines } from "../src/pr/status";
import { pullRequestStatus } from "./status-fixture";

test("finds a hold's taking behind over 100 later label events", async () => {
	const fixture = setup(
		[pull({ checks: null, reviews: page([]), threads: page([]), labels: { nodes: [{ name: "quest:active" }] } })],
		{
			holdFields: {
				timelineItems: {
					pageInfo: { hasPreviousPage: true, startCursor: "c" },
					nodes: Array.from({ length: 100 }, (_, i) => holdEvent(`bug${i}`, "bug")),
				},
			},
			earlier: [
				{
					timelineItems: {
						pageInfo: { hasPreviousPage: true, startCursor: "b" },
						nodes: [holdEvent("taken", "quest:active")],
					},
				},
			],
			eventPages: [{ rows: [] }],
		},
	);
	expect((await pullRequestStatus(pr, fixture.deps)).holds.map(({ token }) => token)).toEqual(["taken"]);
});

const holdEvent = (id: string, label: string, at = "2026-10-07T11:00:00Z") => ({
	__typename: "LabeledEvent",
	id,
	createdAt: at,
	label: { name: label },
});

test("reports the latest acquisition, age, and verified paged event URL for each hold label", async () => {
	const label = "quest:active";
	const body = pull({
		checks: null,
		reviews: page([]),
		threads: page([]),
		labels: { nodes: [{ name: "bug" }, { name: label }] },
	});
	const eventUrl = "https://api.github.com/repos/example/project/issues/events/23";
	const next = "https://api.github.com/repos/example/project/issues/1/events?per_page=100&page=2";
	const fixture = setup([body], {
		now: Date.parse("2026-10-07T12:00:00Z"),
		holdFields: { timelineItems: { nodes: [holdEvent("old", label), holdEvent("new", label)] } },
		eventPages: [
			{ rows: [{ node_id: "old", event: "labeled", label: { name: label }, url: "old-url" }], next },
			{ rows: [{ node_id: "new", event: "labeled", label: { name: label }, url: eventUrl }] },
		],
	});
	const status = await pullRequestStatus(pr, fixture.deps);
	expect(status.holds).toEqual([
		{ label, token: "new", takenAt: "2026-10-07T11:00:00.000Z", age: "1 hour ago", eventUrl },
	]);
	expect(statusLines(status)).toContain(`hold ${label} new 2026-10-07T11:00:00.000Z ${eventUrl} 1 hour ago`);
	expect(fixture.eventRequests).toHaveLength(2);
	expect(status.starterHold).toBeNull();
});

test("a status and a batch of them call a hold abandoned only once its session ended", async () => {
	const holdEnds: HoldEnds = async (holds) =>
		holds.map(({ key }) =>
			key === "ended"
				? { ended: { harness: "claude", session: "s", host: "h", at: "2026-10-07T11:30:00Z" } }
				: { unknown: "not found gone" },
		);
	for (const [key, reason] of [
		["ended", "abandoned"],
		["live", "held"],
	] as const) {
		const read = () =>
			setup(
				[
					pull({
						checks: null,
						reviews: page([]),
						threads: page([]),
						labels: { nodes: [{ name: "quest:active" }] },
					}),
				],
				{
					holdFields: { timelineItems: { nodes: [holdEvent(key, "quest:active")] } },
					eventPages: [{ rows: [] }],
				},
			).deps;
		expect((await pullRequestStatus(pr, { ...read(), holdEnds })).idleReason).toBe(reason);
		expect((await pullRequestStatuses([pr], { ...read(), holdEnds })).map((s) => s.idleReason)).toEqual([reason]);
	}
});

test("retains a hold fact when its acquisition is outside the available timeline", async () => {
	const fixture = setup([
		pull({ checks: null, reviews: page([]), threads: page([]), labels: { nodes: [{ name: "quest:active" }] } }),
	]);
	const status = await pullRequestStatus(pr, fixture.deps);
	expect(status.holds).toEqual([{ label: "quest:active", token: null, takenAt: null, age: null, eventUrl: null }]);
	expect(statusLines(status)).toContain("hold quest:active - - - unknown age");
	expect(fixture.eventRequests).toEqual([]);
});

test("never attaches a URL from a different label or event to a hold token", async () => {
	const body = pull({
		checks: null,
		reviews: page([]),
		threads: page([]),
		// Older quest versions' quest:merge holds nothing, so it reports no hold.
		labels: { nodes: [{ name: "quest:merge" }, { name: "quest:active" }] },
	});
	const fixture = setup([body], {
		holdFields: { timelineItems: { nodes: [holdEvent("token", "quest:active")] } },
		eventPages: [{ rows: [{ node_id: "token", event: "labeled", label: { name: "bug" }, url: "wrong" }] }],
	});
	const { holds } = await pullRequestStatus(pr, fixture.deps);
	expect(holds.map((hold) => [hold.label, hold.eventUrl])).toEqual([["quest:active", null]]);
});

test("reports draft starter ownership as last activity, and does not invent its acquisition time", async () => {
	const draft = pull({
		checks: null,
		reviews: page([]),
		threads: page([]),
		isDraft: true,
		updatedAt: "2026-10-07T11:00:00Z",
	});
	const status = await pullRequestStatus(pr, setup([draft], { now: Date.parse("2026-10-07T12:00:00Z") }).deps);
	expect(status.starterHold).toEqual({ lastActive: "2026-10-07T11:00:00Z", age: "1 hour ago", url: URL_ });
	expect(statusLines(status)).toContain(`starter-hold 2026-10-07T11:00:00Z ${URL_} last active 1 hour ago`);
	for (const change of [{ body: "## Waiting\n\nChoose one." }, { state: "CLOSED" }, { state: "MERGED" }]) {
		const copy = structuredClone(draft);
		Object.assign(copy.data.repository.pullRequest, change);
		expect((await pullRequestStatus(pr, setup([copy]).deps)).starterHold).toBeNull();
	}
});

test("refuses a head moved between the paged state and ownership read", async () => {
	const fixture = setup([pull({ checks: null, reviews: page([]), threads: page([]) })], {
		holdFields: { headRefOid: B },
	});
	await expect(pullRequestStatus(pr, fixture.deps)).rejects.toThrow("head changed while reading its holds");
});

describe("batched statuses", () => {
	/** The GraphQL operations `deps` sends, by name, `STATUS` for the unnamed state query, or `unnamed`. */
	const counting = (deps: ReturnType<typeof setup>["deps"]) => {
		const operations: string[] = [];
		const fetch = deps.fetch;
		deps.fetch = (async (url, init) => {
			if (new URL(String(url)).pathname === "/graphql") {
				const { query } = JSON.parse(String(init?.body)) as { query: string };
				operations.push(/query (\w+)/.exec(query)?.[1] ?? (query.includes("$moreChecks") ? "STATUS" : "unnamed"));
			}
			return fetch(url, init);
		}) as typeof fetch;
		return operations;
	};
	const scenarios: [string, () => ReturnType<typeof setup>][] = [
		[
			"holds",
			() =>
				setup(
					[
						pull({
							checks: null,
							reviews: page([]),
							threads: page([]),
							labels: { nodes: [{ name: "quest:active" }] },
						}),
					],
					{
						now: Date.parse("2026-10-07T12:00:00Z"),
						holdFields: {
							timelineItems: { nodes: [holdEvent("token", "quest:active")] },
						},
						eventPages: [
							{
								rows: [
									{
										node_id: "token",
										event: "labeled",
										label: { name: "quest:active" },
										url: "u",
									},
								],
							},
						],
					},
				),
		],
		[
			"a counted review",
			() =>
				setup([pull({ checks: null, reviews: page([]), threads: page([]) })], {
					statuses: {
						[A]: reviewStatus("SUCCESS", `Risk low, risk file ${RISK_ID}: passed`, A),
					},
				}),
		],
		[
			"a draft its starter holds",
			() =>
				setup(
					[
						pull({
							checks: null,
							reviews: page([]),
							threads: page([]),
							isDraft: true,
						}),
					],
					{
						now: Date.parse("2026-10-07T12:00:00Z"),
					},
				),
		],
	];

	for (const [name, fixture] of scenarios)
		test(`match a status each, with ${name}, from the batched reads`, async () => {
			const alone = fixture();
			const each = counting(alone.deps);
			const expected = await pullRequestStatus(pr, alone.deps);
			const batched = fixture();
			const sent = counting(batched.deps);
			expect(await pullRequestStatuses([pr], batched.deps)).toEqual([expected]);
			expect(each).toContain("HoldOwnership");
			expect(each).toContain("ReviewStatuses");
			expect(sent.filter((operation) => operation === "HoldOwnership" || operation === "ReviewStatuses")).toEqual([]);
			expect(sent.filter((operation) => operation === "STATUS")).toEqual([]);
			expect(sent).toContain("PullStates");
			expect(sent).toContain("HoldOwnerships");
			expect(sent).toContain("ReviewStatusPages");
		});

	test("rereads holds the head has moved past, refusing as a status of its own does", async () => {
		const fixture = setup([pull({ checks: null, reviews: page([]), threads: page([]) })], {
			holdFields: { headRefOid: B },
		});
		const sent = counting(fixture.deps);
		await expect(pullRequestStatuses([pr], fixture.deps)).rejects.toThrow("head changed while reading its holds");
		expect(sent).toContain("HoldOwnership");
	});
});
