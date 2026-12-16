import { expect, test } from "bun:test";
import { replayDecisions } from "../src/legacy-decisions";

test("Worker replay strips only historical empty decision fields", () => {
	const decision = {
		repository: "acme/widget",
		number: 7,
		session: "s1",
		index: 1,
		at: "2026-11-28T10:00:00.000Z",
		title: "Split the schema",
		actor: { role: "implementing", harness: "codex", model: "gpt-6.2-astra", effort: "high", arm: null, cohort: null },
		category: "scope",
		surfaced: true,
		recommended: "Split",
		picked: "Split",
		answer: "agreed",
		load: { prompts: 2, waiting: 1, answerMs: 4000 },
		rulesVersion: "abc123",
	};
	const replay = (fields: object) => replayDecisions(JSON.stringify({ decisions: [{ ...decision, ...fields }] }));
	for (const fields of [{}, { outcome: null, disputes: [] }]) expect(replay(fields)).toEqual({ decisions: [decision] });
	for (const fields of [{ outcome: "reworked" }, { disputes: [{}] }, { disputes: null }, { extra: true }])
		expect(() => replay(fields)).toThrow("malformed decision post");
});
