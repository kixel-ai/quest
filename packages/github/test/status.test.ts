import { expect, test } from "bun:test";
import { ACTIVE_LABEL, AWAITING_PICK_LABEL } from "@kixel-ai/quest-core/hold";

import { GitHubReader } from "../src/client";
import { readHoldFromNode } from "../src/hold";
import { boundedMap, pullRequestStatus, pullRequestStatuses } from "../src/status";
import { page, pr, pull, setup } from "./status-fakes";

test("a status and a batch of them say whether the PR carries quest:awaiting-pick, which is no hold", async () => {
	for (const [names, awaitingPick] of [
		[["bug", "quest:awaiting-pick"], true],
		[["bug"], false],
	] as const) {
		const labels = { nodes: names.map((name) => ({ name })) };
		const read = () => setup([pull({ checks: null, reviews: page([]), threads: page([]), labels })]).deps;
		const statuses = [await pullRequestStatus(pr, read()), ...(await pullRequestStatuses([pr], read()))];
		expect(statuses).toMatchObject([
			{ awaitingPick, holds: [] },
			{ awaitingPick, holds: [] },
		]);
	}
});

test("bounded status work preserves order while limiting active reads", async () => {
	let active = 0;
	let maximum = 0;
	const seen: number[] = [];
	const result = await boundedMap(
		Array.from({ length: 17 }, (_, index) => index),
		8,
		async (index) => {
			active++;
			maximum = Math.max(maximum, active);
			for (let turns = 0; turns <= (17 - index) % 3; turns++) await Promise.resolve();
			seen.push(index);
			active--;
			return index * 2;
		},
	);
	expect(result).toEqual(Array.from({ length: 17 }, (_, index) => index * 2));
	expect(maximum).toBe(8);
	expect(seen).not.toEqual(Array.from({ length: 17 }, (_, index) => index));
});

test("status reads hold fields from PullStates without a HoldOwnership sweep", async () => {
	const fake = setup([pull({ checks: null, reviews: page([]), threads: page([]) })]);
	await pullRequestStatuses([pr], fake.deps);
	const state = fake.texts.find((query) => query.includes("query PullStates("));
	expect(state).toContain("number url");
	expect(state).toContain("labels(first: 100)");
	expect(state).toContain("timelineItems(last: 100, itemTypes: [LABELED_EVENT])");
	expect(state).toContain("claim: commits(first: 1)");
	expect(fake.holdQueries).toEqual([]);
});

test("readHoldFromNode paginates label events and enriches an active hold once", async () => {
	const active = {
		__typename: "LabeledEvent",
		id: "hold-event",
		createdAt: "2026-10-07T11:00:00Z",
		label: { name: ACTIVE_LABEL },
		actor: { login: "agent" },
	};
	const firstPage = Array.from({ length: 100 }, (_, index) => ({
		__typename: "LabeledEvent",
		id: `other-${index}`,
		createdAt: "2026-10-07T10:00:00Z",
		label: { name: "other" },
		actor: { login: "someone" },
	}));
	const node = pull({
		labels: { nodes: [{ name: ACTIVE_LABEL }] },
		timelineItems: { pageInfo: { hasPreviousPage: true, startCursor: "cursor" }, nodes: firstPage },
	}).data.repository.pullRequest;
	const earlier = pull({
		timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [active] },
	}).data.repository.pullRequest;
	const fake = setup([], {
		earlier: [earlier],
		eventPages: [
			{
				rows: [
					{
						node_id: active.id,
						event: "labeled",
						label: { name: ACTIVE_LABEL },
						url: "https://api.github.com/repos/example/project/issues/events/hold-event",
					},
				],
			},
		],
	});
	const ownership = await readHoldFromNode(new GitHubReader(fake.deps), pr, node);
	expect(ownership).toMatchObject({
		holds: [
			{
				label: ACTIVE_LABEL,
				token: active.id,
				eventUrl: "https://api.github.com/repos/example/project/issues/events/hold-event",
			},
		],
		held: { key: active.id, login: "agent" },
	});
	expect(fake.eventRequests).toEqual(["https://api.github.com/repos/example/project/issues/1/events?per_page=100"]);
});

test("readHoldFromNode preserves starter holds and awaiting-pick labels", async () => {
	const fake = setup([]);
	const node = pull({
		isDraft: true,
		labels: { nodes: [{ name: AWAITING_PICK_LABEL }] },
		claim: { nodes: [{ commit: { oid: "claim" } }] },
	}).data.repository.pullRequest;
	const ownership = await readHoldFromNode(new GitHubReader(fake.deps), pr, node);
	expect(ownership).toMatchObject({
		awaitingPick: true,
		holds: [],
		starter: { lastActive: "2026-10-07T12:00:00Z", url: "https://github.com/example/project/pull/1" },
		held: { key: "claim", login: "maintainer" },
	});
	expect(fake.eventRequests).toEqual([]);
});
