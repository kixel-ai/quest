// Queue events the `quest land` daemon reports to the ingest server.
import { expect, test } from "bun:test";
import type { GitHub } from "@kixel-ai/quest-core/github/client";
import { queueReporter } from "../packages/cli/src/land-events";
import { observeQueue } from "../packages/cli/src/land-watch";

const pull = (removals: { id: string; reason: string }[], queued: boolean) => ({
	id: "PR_1",
	number: 1,
	headRefOid: "aaa",
	mergeQueueEntry: queued ? { id: "MQE", state: "AWAITING_CHECKS" } : null,
	removals: { pageInfo: { hasNextPage: false }, nodes: removals },
});

test("a GitHub queue drop requeued between two polls still reports the drop and its reason", () => {
	const events: string[] = [];
	const report = queueReporter(
		"acme/proj",
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => 0,
			warn: () => {},
			fetch: (async (_input, init) => {
				const [event] = JSON.parse(String(init?.body)).events;
				events.push(`${event.state} ${event.candidate} ${event.reason ?? "-"}`);
				return Response.json({ rows: {} });
			}) as typeof fetch,
		},
	)!;
	const observe = observeQueue(report, () => {});
	const github = {} as GitHub;
	// An old removal, from before the daemon saw the entry, drops nothing.
	observe([pull([{ id: "R0", reason: "MANUAL" }], true)], github);
	observe(
		[
			pull(
				[
					{ id: "R0", reason: "MANUAL" },
					{ id: "R1", reason: "FAILED_CHECKS" },
				],
				true,
			),
		],
		github,
	);
	observe(
		[
			pull(
				[
					{ id: "R0", reason: "MANUAL" },
					{ id: "R1", reason: "FAILED_CHECKS" },
				],
				true,
			),
		],
		github,
	);
	expect(events).toEqual(["testing aaa -", "dropped aaa FAILED_CHECKS", "testing aaa -"]);
});

test("a misconfigured ingest server leaves the queue running without reporting", () => {
	const warnings: string[] = [];
	const deps = { now: () => 0, warn: (line: string) => warnings.push(line), fetch };
	expect(queueReporter("acme/proj", "main", { QUEST_INGEST_TOKEN: "host" }, deps)).toBeUndefined();
	expect(warnings).toEqual([expect.stringContaining("QUEST_INGEST_TOKEN is set without QUEST_INGEST_URL")]);
});
