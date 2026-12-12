import { chmodSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { recorded } from "../packages/cli/src/models-record";
import { QueryUnavailableError, query } from "../packages/cli/src/query";
import {
	type WriterRow,
	iterateEntry,
	knownWriters,
	parseWriterRows,
	pullWriters,
	writerSql,
} from "../packages/cli/src/writers";
import { Tree } from "./fixture";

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
	expect(iterateEntry({ ...entry, arm: "A", cohort: "l-backup-writer" })).toMatchObject({
		harness: "codex",
		model: "gpt-6.3-astra",
		effort: "high",
		arm: "A",
		cohort: "l-backup-writer",
	});
	expect(() => iterateEntry({ ...armed, cohort: "ended" })).toThrow("cohort ended has ended");
	expect(() => iterateEntry({ ...armed, arm: null, cohort: null })).toThrow("ran no writer A/B arm");
});

test("the writer query names only a well-formed PR, and its rows parse strictly", () => {
	const sql = writerSql({ repository: "Kixel-AI/quest", repositoryId: 9, number: 7 });
	expect(sql).toContain("(id = 9 OR unresolved = 'kixel-ai/quest') AND has(pulls, 7)");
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

test("review writer discovery keeps the transcript model and uses PR Implementers only during a query outage", async () => {
	const tree = new Tree().write(
		"projects/-w/session.jsonl",
		'{"type":"assistant","timestamp":"2026-12-01T10:00:00Z","message":{"model":"claude-sonnet-5-5"}}\n',
	);
	const home = tree.path;
	const pull = { repository: "acme/widget", repositoryId: 9, number: 7 };
	const turn = { harness: "claude", session: "session" } as const;
	const endpoint = "https://query.test/api/query?format=json";
	const env = { CLAUDE_CONFIG_DIR: home, QUEST_INGEST_URL: "https://query.test", QUEST_QUERY_TOKEN: "reader" };
	const warnings: string[] = [];
	let bodyReads = 0;
	const deps = {
		env,
		home,
		async pullModels() {
			bodyReads++;
			return recorded(
				"## Models\n- Implementer: Claude Code, Opus 5.5, high\n- Implementer: Codex\n" +
					"- Implementer: Codex, openai/gpt-6.2-sol, high\n## Validation\n- Implementer: some-other-model-1\n",
			);
		},
		warn: (message: string) => warnings.push(message),
	};
	const healthy = (async () => new Response(JSON.stringify(row({ model: "gpt-6.2-astra" })))) as typeof fetch;
	expect(await knownWriters(pull, turn, { ...deps, fetch: healthy })).toEqual(["claude-sonnet-5-5", "gpt-6.2-astra"]);

	for (const [status, body, message] of [
		[302, "", "HTTP 302"],
		[400, "bad SQL", "HTTP 400"],
		[401, "unauthorized", "HTTP 401"],
		[403, "forbidden", "HTTP 403"],
		[200, "invalid NDJSON", "JSON"],
		[200, JSON.stringify(row({ cost: undefined })), "cost is not a number"],
	] as const) {
		const fetch = (async () => new Response(body, { status })) as typeof globalThis.fetch;
		await expect(knownWriters(pull, turn, { ...deps, fetch })).rejects.toThrow(message);
	}
	await expect(
		knownWriters(pull, turn, { ...deps, env: { ...env, QUEST_INGEST_URL: "invalid" }, fetch: healthy }),
	).rejects.toThrow("is not a URL");
	tree.write("quest/query.json", "{");
	chmodSync(join(home, "quest", "query.json"), 0o600);
	await expect(
		knownWriters(pull, turn, {
			...deps,
			env: { ...env, XDG_CONFIG_HOME: home, QUEST_QUERY_TOKEN: undefined },
			fetch: healthy,
		}),
	).rejects.toThrow("query.json is not JSON");
	expect(bodyReads).toBe(0);
	expect(warnings).toEqual([]);

	for (const outcome of [
		{ response: new Response("maintenance", { status: 503 }), reason: "answered HTTP 503" },
		{ error: new TypeError("connection refused"), reason: "failed: connection refused" },
		{
			error: new DOMException("the operation timed out", "TimeoutError"),
			reason: "failed: the operation timed out",
		},
	]) {
		const fetch = (async () => {
			if (outcome.error) throw outcome.error;
			return outcome.response!.clone();
		}) as typeof globalThis.fetch;
		await expect(query("SELECT 1", "json", { env, fetch })).rejects.toBeInstanceOf(QueryUnavailableError);
		expect(await knownWriters(pull, turn, { ...deps, fetch })).toEqual([
			"claude-sonnet-5-5",
			"claude-opus-5-5",
			"gpt-6.2-sol",
		]);
		expect(warnings.at(-1)).toBe(
			`${endpoint} ${outcome.reason}. Using the local transcript and the PR's ## Models for writer lookup.`,
		);
	}
	expect(bodyReads).toBe(3);
});
