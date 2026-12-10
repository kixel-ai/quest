// Iterates and reviews read a PR's writer, and `quest usage` its posted reviews, from the rows the ingest server
// stores, through `/api/query`, across a repository rename.

import { createHash } from "node:crypto";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { readPostedReviews } from "../../cli/src/posted-reviews";
import { iterateEntry, knownWriters, readPullWriters } from "../../cli/src/writers";
import { insert } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { ingestTokens, tokenDigests } from "../src/auth";
import { startClickHouse, type TestServer } from "./clickhouse";
import { DAY, repositoryId, reviewRun, round, session } from "./seed";

const TOKEN = "query-token";
const PASSWORD = "reader-secret";

let clickhouse: TestServer;
let server: ReturnType<typeof Bun.serve>;
let env: NodeJS.ProcessEnv;

const spend = (model: string | null, effort: string | null, cost: number) => ({
	model,
	effort,
	input: 1,
	cache_write: 0,
	cache_read: 0,
	output: 1,
	cost,
	complete: true,
});

const iso = (ms: number) => new Date(ms).toISOString();

// acme/widget was acme/gadget until RENAMED, and then another repository, OTHER, took acme/gadget.
const WIDGET = repositoryId("acme/widget");
const OTHER = repositoryId("acme/reused");
const NOW = Date.now();
const RENAMED = NOW - 4 * DAY;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	await migrate(clickhouse.admin, PASSWORD);
	const now = NOW;
	await insert({ ...clickhouse.admin, database: DATABASE }, "sessions", [
		// The armed writer that started PR 5: Opus is its largest priced model; the spend naming no model is skipped.
		session({
			session: "start",
			repository: "acme/widget",
			pulls: [5],
			start: iso(now - 3 * DAY),
			arm: "B",
			cohort: "m-writer-effort",
			model: "claude-opus-5-5",
			effort: "medium",
			models: [spend("claude-opus-5-5", "medium", 4), spend(null, null, 10)],
		}),
		// An iterate split over two PRs: half its Sol spend counts toward PR 5.
		session({
			harness: "codex",
			session: "iterate",
			repository: "acme/widget",
			pulls: [5, 6],
			role: "iterating",
			start: iso(now - 2 * DAY),
			models: [spend("gpt-6.2-sol", "xhigh", 6)],
		}),
		// Neither a reviewer's spend nor another repository's PR 5 writes it.
		session({
			session: "review",
			repository: "acme/widget",
			pulls: [5],
			role: "reviewing",
			models: [spend("claude-fable-5-2", "high", 100)],
		}),
		session({
			session: "elsewhere",
			repository: "acme/other",
			pulls: [5],
			models: [spend("gpt-6.2-sol", "high", 100)],
		}),
		// PR 8's armed writer has no priced model yet; it still enrolls the PR.
		session({
			session: "fresh",
			repository: "acme/widget",
			pulls: [8],
			arm: "B",
			cohort: "m-writer-effort",
			models: [],
		}),
		// PR 6's own writer, on the same model as the iterate's half.
		session({
			harness: "codex",
			session: "six",
			repository: "acme/widget",
			pulls: [6],
			models: [spend("gpt-6.2-sol", "high", 1)],
		}),
		// PR 9's writers before the rename: one whose sender carried the ID, and one resolved by the name it then had.
		session({
			session: "carried",
			repository: "acme/gadget",
			repository_id: WIDGET,
			pulls: [9],
			models: [spend("claude-opus-5-5", "high", 3)],
		}),
		session({
			session: "named",
			repository: "acme/gadget",
			repository_id: 0,
			named_at: iso(RENAMED - DAY),
			pulls: [9],
			models: [spend("gpt-6.2-sol", "high", 2)],
		}),
		// The repository that took the old name writes its own PR 9.
		session({
			session: "reused",
			repository: "acme/gadget",
			repository_id: 0,
			named_at: iso(NOW - DAY),
			pulls: [9],
			models: [spend("claude-fable-5-2", "high", 100)],
		}),
	]);
	const db = { ...clickhouse.admin, database: DATABASE };
	await insert(db, "repository_names", [
		{ repository_id: WIDGET, name: "acme/gadget", at: "2000-01-01T00:00:00Z", source: "seed" },
		{ repository_id: WIDGET, name: "acme/widget", at: iso(RENAMED), source: "repository.renamed" },
		{ repository_id: OTHER, name: "acme/gadget", at: iso(NOW - 2 * DAY), source: "repository.renamed" },
	]);
	// PR 9's review, posted under the old name before the rename, settled under the new one after it.
	await insert(db, "review_runs", [
		reviewRun({
			repository: "acme/gadget",
			repository_id: WIDGET,
			number: 9,
			run: "r1",
			tier: "high",
			classified: "high",
		}),
		reviewRun({
			repository: "acme/gadget",
			repository_id: OTHER,
			number: 9,
			run: "r2",
			tier: "low",
			classified: "low",
		}),
	]);
	await insert(db, "review_rounds", [
		round({
			repository: "acme/gadget",
			repository_id: 0,
			named_at: iso(RENAMED - DAY),
			number: 9,
			run: "r1",
			session: "s1",
			findings: 2,
		}),
		round({
			repository: "acme/gadget",
			repository_id: OTHER,
			number: 9,
			run: "r2",
			session: "s2",
			harness: "claude",
		}),
	]);
	const finding = (repository: string, session: string, n: number, severity: string) => ({
		repository,
		number: 9,
		harness: session === "s1" ? "codex" : "claude",
		session,
		round: 1,
		note: false,
		finding: n,
		path: "a.ts",
		line_start: null,
		line_end: null,
		severity,
		title: `finding ${n}`,
		body: null,
	});
	await insert(db, "review_findings", [
		{ ...finding("acme/gadget", "s1", 1, "high"), ingested_at: iso(RENAMED - DAY) },
		{ ...finding("acme/gadget", "s1", 2, "medium"), ingested_at: iso(RENAMED - DAY) },
		finding("acme/gadget", "s2", 1, "low"),
	]);
	const key = { number: 9, harness: "codex", session: "s1", round: 1 };
	await insert(db, "finding_outcomes", [
		{ ...key, repository: "acme/widget", repository_id: WIDGET, finding: 1, outcome: "fixed", reason: "done" },
	]);
	await insert(db, "finding_supersessions", [{ ...key, repository: "acme/widget", finding: 2, reason: "carried" }]);
	const digest = createHash("sha256").update(TOKEN).digest("hex");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: {
				readonly: { url: clickhouse.admin.url, user: READONLY_USER, password: PASSWORD, database: DATABASE },
				tokens: tokenDigests(digest),
			},
			ingest: {
				db: { ...clickhouse.admin, database: DATABASE },
				tokens: ingestTokens(`kixelated:1@workstation=${createHash("sha256").update("ingest").digest("hex")}`),
				oidc: null,
				now: Date.now,
			},
		}),
	});
	env = { QUEST_INGEST_URL: server.url.origin, QUEST_QUERY_TOKEN: TOKEN };
});

afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

test("a PR's writers are every model its writing sessions spent on, with its first armed session's arm", async () => {
	const writers = await readPullWriters(
		{ repository: "acme/widget", repositoryId: WIDGET, number: 5 },
		{ env, fetch },
	);
	// Opus's 4 outspends the half of Sol's 6 that PR 5 shares with PR 6.
	expect(writers).toEqual({ models: ["claude-opus-5-5", "gpt-6.2-sol"], arm: "B", cohort: "m-writer-effort" });
	// An iterate after a resize keeps the arm's entry while its cohort runs.
	expect(iterateEntry(writers!)).toEqual({
		harness: "claude",
		model: "claude-opus-5-5",
		effort: "medium",
		arm: "B",
		cohort: "m-writer-effort",
	});
	expect(
		await readPullWriters({ repository: "Acme/Widget", repositoryId: WIDGET, number: 6 }, { env, fetch }),
	).toEqual({
		models: ["gpt-6.2-sol"],
		arm: null,
		cohort: null,
	});
	expect(
		await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 7 }, { env, fetch }),
	).toBeNull();
	expect(
		await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 8 }, { env, fetch }),
	).toEqual({
		models: [],
		arm: "B",
		cohort: "m-writer-effort",
	});
});

test("a review counts the PR's recorded writer, and reads none without the query token", async () => {
	const pull = { repository: "acme/widget", repositoryId: WIDGET, number: 5 };
	expect(await knownWriters(pull, null, { env, fetch, home: "/nonexistent" })).toEqual([
		"claude-opus-5-5",
		"gpt-6.2-sol",
	]);
	// No `query.json` either: an empty env alone would read this host's own and query its server.
	const unconfigured = { XDG_CONFIG_HOME: "/nonexistent" };
	expect(await knownWriters(pull, null, { env: unconfigured, fetch, home: "/nonexistent" })).toEqual([]);
	expect(await knownWriters(undefined, null, { env, fetch, home: "/nonexistent" })).toEqual([]);
	// A configured server that refuses fails the review rather than dropping the writer.
	await expect(
		knownWriters(pull, null, { env: { ...env, QUEST_QUERY_TOKEN: "wrong" }, fetch, home: "/nonexistent" }),
	).rejects.toThrow(/HTTP 401/);
});

test("a renamed repository's PR keeps the writers and reviews posted under its former name", async () => {
	expect(
		await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 9 }, { env, fetch }),
	).toEqual({
		models: ["claude-opus-5-5", "gpt-6.2-sol"],
		arm: null,
		cohort: null,
	});
	const posted = (await readPostedReviews({ owner: "acme", repo: "widget", id: WIDGET }, [9], { env, fetch })).get(9);
	expect(posted?.risk.tier).toBe("high");
	expect(posted?.reviewers).toEqual([{ harness: "codex", session: "s1" }]);
	expect(posted?.review.map((seat) => [seat.sessions, seat.tally])).toEqual([
		[
			["s1"],
			{
				rounds: 1,
				first: { high: 1, medium: 1, low: 0 },
				findings: { high: 1, medium: 0, low: 0 },
				fixed: 1,
				refuted: 0,
				settled: 0,
				open: 0,
			},
		],
	]);
	// The repository that took the old name reads only its own.
	const reused = await readPostedReviews({ owner: "acme", repo: "gadget", id: OTHER }, [9], { env, fetch });
	expect(reused.get(9)?.reviewers).toEqual([{ harness: "claude", session: "s2" }]);
});
