import { expect, test } from "bun:test";

import { pullRequestStatus, pullRequestStatuses } from "../src/status";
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
