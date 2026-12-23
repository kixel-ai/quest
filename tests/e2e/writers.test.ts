// Iterates and reviews read a PR's writer from the rows the ingest server
// stores, through `/api/query`, across a repository rename.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { iterateEntry, knownWriters, readPullWriters } from "@kixel-ai/quest-cli/pr/writers";
import { ingestTokens, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { DAY, repositoryId, session } from "@kixel-ai/quest-server/test/seed";

const TOKEN = "query-token";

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
	const clickhouse = await sharedClickHouse();
	const now = NOW;
	await insert(clickhouse.db, "sessions", [
		// The armed writer that started PR 5: Opus is its largest priced model; the spend naming no model is skipped.
		session({
			session: "start",
			repository: "acme/widget",
			pulls: [5],
			start: iso(now - 3 * DAY),
			arm: "B",
			cohort: "m-backup-writer",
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
			cohort: "m-backup-writer",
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
	const db = clickhouse.db;
	await insert(db, "repository_names", [
		{ repository_id: WIDGET, name: "acme/gadget", at: "2000-01-01T00:00:00Z", source: "seed" },
		{ repository_id: WIDGET, name: "acme/widget", at: iso(RENAMED), source: "repository.renamed" },
		{ repository_id: OTHER, name: "acme/gadget", at: iso(NOW - 2 * DAY), source: "repository.renamed" },
	]);
	const digest = createHash("sha256").update(TOKEN).digest("hex");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: {
				readonly: clickhouse.reader,
				tokens: tokenDigests(digest),
			},
			ingest: {
				db: clickhouse.db,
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
});

test("a PR's writers are every model its writing sessions spent on, with its first armed session's arm", async () => {
	const writers = await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 5 }, { env, fetch });
	// Opus's 4 outspends the half of Sol's 6 that PR 5 shares with PR 6.
	expect(writers).toEqual({ models: ["claude-opus-5-5", "gpt-6.2-sol"], arm: "B", cohort: "m-backup-writer" });
	// The recorded arm survives for attribution but no longer overrides the iterate's size ladder.
	expect(() => iterateEntry(writers!)).toThrow("cohort m-backup-writer has ended");
	expect(await readPullWriters({ repository: "Acme/Widget", repositoryId: WIDGET, number: 6 }, { env, fetch })).toEqual(
		{
			models: ["gpt-6.2-sol"],
			arm: null,
			cohort: null,
		},
	);
	expect(
		await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 7 }, { env, fetch }),
	).toBeNull();
	expect(await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 8 }, { env, fetch })).toEqual(
		{
			models: [],
			arm: "B",
			cohort: "m-backup-writer",
		},
	);
});

test("a review counts the PR's recorded writer, and reads none without the query token", async () => {
	const pull = { repository: "acme/widget", repositoryId: WIDGET, number: 5 };
	const deps = {
		env,
		fetch,
		home: "/nonexistent",
		pullModels: async () => null,
		warn: (message: string) => {
			throw new Error(message);
		},
	};
	expect(await knownWriters(pull, null, deps)).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
	// No token in the environment or the config directory, which would otherwise be this host's own.
	expect(await knownWriters(pull, null, { ...deps, env: { XDG_CONFIG_HOME: "/nonexistent" } })).toEqual([]);
	expect(await knownWriters(undefined, null, deps)).toEqual([]);
	// A configured server that refuses fails the review rather than dropping the writer.
	await expect(knownWriters(pull, null, { ...deps, env: { ...env, QUEST_QUERY_TOKEN: "wrong" } })).rejects.toThrow(
		/HTTP 401/,
	);
});

test("a renamed repository's PR keeps the writers posted under its former name", async () => {
	expect(await readPullWriters({ repository: "acme/widget", repositoryId: WIDGET, number: 9 }, { env, fetch })).toEqual(
		{
			models: ["claude-opus-5-5", "gpt-6.2-sol"],
			arm: null,
			cohort: null,
		},
	);
});
