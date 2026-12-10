import { expect, test } from "bun:test";

import { type WriterRow, iterateEntry, parseWriterRows, pullWriters, writerSql } from "../packages/cli/src/writers";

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

test("a PR's writers are every model it spent on, most first, skipping a null model", () => {
	expect(pullWriters([])).toBeNull();
	expect(pullWriters([row({ model: null })])).toBeNull();
	// An armed session with no priced model yet still enrolls the PR.
	expect(pullWriters([row({ model: null, arm: "B", cohort: "m-writer-effort" })])).toEqual({
		models: [],
		arm: "B",
		cohort: "m-writer-effort",
	});
	const writers = pullWriters([
		row({ model: "gpt-6.2-sol", harness: "codex", effort: "xhigh", cost: 3 }),
		row({ effort: "high", cost: 1, arm: "A", cohort: "old" }),
		// Spellings of one model count together.
		row({ model: "Opus 5.5", effort: "medium", cost: 2.5, arm: "B", cohort: "m-writer-effort" }),
		row({ model: null, cost: 50 }),
	]);
	// Opus's 3.5 outspends Sol's 3; the first armed session enrolled the PR.
	expect(writers).toEqual({ models: ["claude-opus-5-5", "gpt-6.2-sol"], arm: "A", cohort: "old" });
});

test("an iterate runs its arm's entry while the cohort runs, and fails otherwise", () => {
	const armed = { harness: "claude", model: "claude-opus-5-5", effort: "medium", arm: "B" as const };
	const entry = { ...armed, cohort: "m-writer-effort" };
	// The cohort's enrollment entry, whatever size the iterate runs at.
	expect(iterateEntry(entry)).toEqual(entry);
	expect(iterateEntry({ ...entry, arm: "A", cohort: "l-neon-writer" })).toMatchObject({
		harness: "claude",
		arm: "A",
		cohort: "l-neon-writer",
	});
	expect(() => iterateEntry({ ...armed, cohort: "ended" })).toThrow("cohort ended has ended");
	expect(() => iterateEntry({ ...armed, arm: null, cohort: null })).toThrow("ran no writer A/B arm");
});

test("the writer query names only a well-formed PR, and its rows parse strictly", () => {
	const sql = writerSql({ repository: "Kixel-AI/quest", repositoryId: 9, number: 7 });
	expect(sql).toContain("AS id) = 9");
	expect(sql).toContain("OR (id = 0 AND repository = 'kixel-ai/quest'))");
	expect(sql).toContain("has(pulls, 7)");
	expect(() => writerSql({ repository: "a'b/c", repositoryId: 9, number: 7 })).toThrow("is not a repository name");
	expect(() => writerSql({ repository: "a/c", repositoryId: 0, number: 7 })).toThrow("is not a repository ID");
	expect(() => writerSql({ repository: "a/c", repositoryId: 9, number: 0 })).toThrow("is not a PR number");
	const json =
		'{"harness":"claude","session":"s","start":"x","arm":"B","cohort":"c","model":null,"effort":null,"cost":2}\n';
	expect(parseWriterRows(json)).toEqual([
		{ harness: "claude", session: "s", start: "x", arm: "B", cohort: "c", model: null, effort: null, cost: 2 },
	]);
	expect(() => parseWriterRows(json.replace('"B"', '"C"'))).toThrow("names arm C");
	expect(() => parseWriterRows(json.replace('"cost":2', '"cost":"2"'))).toThrow("cost is not a number");
});
