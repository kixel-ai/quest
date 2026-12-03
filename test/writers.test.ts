import { expect, test } from "bun:test";

import { type WriterRow, iterateEntry, parseWriterRows, pullWriter, writerSql } from "../packages/cli/src/writers";

const row = (fields: Partial<WriterRow>): WriterRow => ({
	harness: "claude",
	session: "s",
	start: "2026-12-01 10:00:00.000",
	arm: null,
	cohort: null,
	model: "claude-opus-5-5",
	effort: "high",
	cost: 1,
	...fields,
});

test("a PR's writer sums each model's spend across sessions and efforts, skipping a null model", () => {
	expect(pullWriter([])).toBeNull();
	expect(pullWriter([row({ model: null })])).toBeNull();
	const writer = pullWriter([
		row({ model: "gpt-6.2-sol", harness: "codex", effort: "xhigh", cost: 3 }),
		row({ effort: "high", cost: 1, arm: "A", cohort: "old" }),
		row({ effort: "medium", cost: 2.5, arm: "B", cohort: "m-writer-effort" }),
		row({ model: null, cost: 50 }),
	]);
	// Opus's 3.5 outspends Sol's 3, at the effort it spent most at; the first armed session enrolled the PR.
	expect(writer).toEqual({ harness: "claude", model: "claude-opus-5-5", effort: "medium", arm: "A", cohort: "old" });
	// Spellings of one model count together.
	expect(pullWriter([row({ model: "Opus 5.5", cost: 2 }), row({ model: "gpt-6.2-sol", cost: 1.5 })])?.model).toBe(
		"claude-opus-5-5",
	);
});

test("an iterate keeps its arm while the cohort runs, else the writer's own model at its size", () => {
	const armed = { harness: "claude", model: "claude-opus-5-5", effort: "medium", arm: "B" as const };
	expect(iterateEntry("M", { ...armed, cohort: "m-writer-effort" })).toEqual({
		harness: "claude",
		model: "claude-opus-5-5",
		effort: "medium",
		arm: "B",
		cohort: "m-writer-effort",
	});
	// An ended cohort's PR iterates on its writer's model, at the size's effort for it.
	expect(iterateEntry("M", { ...armed, cohort: "ended" })).toEqual({
		harness: "claude",
		model: "claude-opus-5-5",
		effort: "high",
		arm: null,
		cohort: null,
	});
	expect(iterateEntry("XS", { ...armed, arm: null, cohort: null, model: "gpt-6.2-sol" }).effort).toBe("xhigh");
	expect(() => iterateEntry("M", { ...armed, arm: null, cohort: null, model: "kimi-9" })).toThrow(
		"no write list names kimi-9",
	);
});

test("the writer query names only a well-formed PR, and its rows parse strictly", () => {
	expect(writerSql({ owner: "Kixel-AI", repo: "quest", number: 7 })).toContain(
		"repository = 'kixel-ai/quest' AND has(pulls, 7)",
	);
	expect(() => writerSql({ owner: "a'b", repo: "c", number: 7 })).toThrow("is not a repository name");
	expect(() => writerSql({ owner: "a", repo: "c", number: 0 })).toThrow("is not a PR number");
	const json =
		'{"harness":"claude","session":"s","start":"x","arm":"B","cohort":"c","model":null,"effort":null,"cost":2}\n';
	expect(parseWriterRows(json)).toEqual([
		{ harness: "claude", session: "s", start: "x", arm: "B", cohort: "c", model: null, effort: null, cost: 2 },
	]);
	expect(() => parseWriterRows(json.replace('"B"', '"C"'))).toThrow("names arm C");
	expect(() => parseWriterRows(json.replace('"cost":2', '"cost":"2"'))).toThrow("cost is not a number");
});
