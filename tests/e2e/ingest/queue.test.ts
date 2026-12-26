import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestServer, iso, NOW, QUEST_ID, QUEUE_TOKEN, sha } from "./server";

const { post, postTwice, select } = ingestServer();

test("queue events land", async () => {
	const event = {
		repository: "kixel-ai/quest",
		base: "main",
		number: 7,
		candidate: sha(7),
		state: "dropped",
		at: iso(NOW - 1000),
		durationMs: 90_000,
		reason: "checks failed",
		failures: [
			{ workflow: "Queue build", job: "Build", step: "just gate", units: ["test:packages/land", "tsc"] },
			{ workflow: "Queue build", job: "Lint", step: null, units: [] },
		],
	};
	expect(await postTwice(INGEST.queue.path, { repositoryId: QUEST_ID, events: [event] }, QUEUE_TOKEN)).toEqual({
		rows: { queue_events: 1 },
	});
	expect(await select("SELECT repository_id, state, duration_ms, reason, host FROM queue_events FINAL")).toEqual([
		{ repository_id: QUEST_ID, state: "dropped", duration_ms: 90000, reason: "checks failed", host: "land" },
	]);
	// Why queue builds fail, counted by unit.
	expect(
		await select(
			"SELECT f.job AS job, f.step AS step, unit FROM queue_events FINAL ARRAY JOIN failures AS f LEFT ARRAY JOIN f.units AS unit ORDER BY job, unit",
		),
	).toEqual([
		{ job: "Build", step: "just gate", unit: "test:packages/land" },
		{ job: "Build", step: "just gate", unit: "tsc" },
		{ job: "Lint", step: null, unit: "" },
	]);
	expect(
		(await post(INGEST.queue.path, { repositoryId: QUEST_ID, events: [{ ...event, commit: sha(77) }] }, QUEUE_TOKEN))
			.status,
	).toBe(400);
});
