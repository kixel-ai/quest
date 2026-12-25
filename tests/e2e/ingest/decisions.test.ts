import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestServer, iso, NOW } from "./server";

const { post, postTwice, select } = ingestServer();

test("decisions land", async () => {
	const decision = {
		repository: "kixel-ai/quest",
		number: 7,
		session: "s1",
		index: 1,
		at: iso(NOW - 60_000),
		title: "split the PR",
		actor: {
			role: "implementing",
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			arm: null,
			cohort: null,
		},
		category: "scope",
		surfaced: true,
		recommended: "split",
		picked: "split",
		answer: "agreed",
		load: { prompts: 2, waiting: 1, answerMs: 5000 },
		rulesVersion: "v1",
	};
	expect(await postTwice(INGEST.decisions.path, { decisions: [decision] })).toEqual({ rows: { decisions: 1 } });
	expect(await select("SELECT harness, ordinal, answer, prompts, answer_ms, dialog_id FROM decisions FINAL")).toEqual([
		{
			harness: "claude",
			ordinal: 1,
			answer: "agreed",
			prompts: 2,
			answer_ms: 5000,
			dialog_id: null,
		},
	]);
	// A sender naming the prompt stores it; an unasked decision names none, and an empty one is refused.
	expect(
		await postTwice(INGEST.decisions.path, { decisions: [{ ...decision, index: 3, dialogId: "toolu_01" }] }),
	).toEqual({ rows: { decisions: 1 } });
	expect(await select("SELECT dialog_id FROM decisions FINAL WHERE ordinal = 3")).toEqual([{ dialog_id: "toolu_01" }]);
	// An ad-hoc session's decision lands under the interactive role.
	const interactive = { ...decision, index: 4, actor: { ...decision.actor, role: "interactive" } };
	expect(await postTwice(INGEST.decisions.path, { decisions: [interactive] })).toEqual({ rows: { decisions: 1 } });
	expect(await select("SELECT role FROM decisions FINAL WHERE ordinal = 4")).toEqual([{ role: "interactive" }]);
	expect((await post(INGEST.decisions.path, { decisions: [{ ...decision, dialogId: "" }] })).status).toBe(400);
	const unasked = {
		...decision,
		surfaced: false,
		recommended: null,
		picked: null,
		answer: null,
		load: { prompts: 2, waiting: 1, answerMs: null },
	};
	expect((await post(INGEST.decisions.path, { decisions: [{ ...unasked, dialogId: "toolu_01" }] })).status).toBe(400);
	for (const legacy of [{ outcome: null }, { disputes: [] }, { category: "review-dispute" }]) {
		expect((await post(INGEST.decisions.path, { decisions: [{ ...decision, ...legacy }] })).status).toBe(400);
	}
	expect(
		await select(
			"SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'decisions' AND name = 'disputes'",
		),
	).toEqual([]);
});
