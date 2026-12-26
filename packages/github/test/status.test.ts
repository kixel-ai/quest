import { expect, test } from "bun:test";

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
