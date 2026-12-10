// Iterates and reviews read a PR's writer from the sessions the ingest server stores, through `/api/query`.

import { createHash } from "node:crypto";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { iterateEntry, knownWriters, readPullWriters } from "../../cli/src/writers";
import { insert } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { ingestTokens, tokenDigests } from "../src/auth";
import { startClickHouse, type TestServer } from "./clickhouse";
import { DAY, session } from "./seed";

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

beforeAll(async () => {
	clickhouse = await startClickHouse();
	await migrate(clickhouse.admin, PASSWORD);
	const now = Date.now();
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
	]);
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
	const writers = await readPullWriters({ owner: "acme", repo: "widget", number: 5 }, { env, fetch });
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
	expect(await readPullWriters({ owner: "Acme", repo: "Widget", number: 6 }, { env, fetch })).toEqual({
		models: ["gpt-6.2-sol"],
		arm: null,
		cohort: null,
	});
	expect(await readPullWriters({ owner: "acme", repo: "widget", number: 7 }, { env, fetch })).toBeNull();
	expect(await readPullWriters({ owner: "acme", repo: "widget", number: 8 }, { env, fetch })).toEqual({
		models: [],
		arm: "B",
		cohort: "m-writer-effort",
	});
});

test("a review counts the PR's recorded writer, and reads none without the query token", async () => {
	const pull = { repository: "acme/widget", number: 5 };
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
	await expect(
		knownWriters(pull, null, { ...deps, env: { ...env, QUEST_QUERY_TOKEN: "wrong" } }),
	).rejects.toThrow(/HTTP 401/);
});
