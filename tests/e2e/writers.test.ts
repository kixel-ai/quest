// Iterates and reviews read a PR's writer from the rows the ingest server
// stores, through `/ingest/pr-state`, across a repository rename.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { iterateWriters } from "@kixel-ai/quest-cli/pr/writers";
import { WRITERS } from "@kixel-ai/quest-cli/review/models";
import { prState } from "@kixel-ai/quest-cli/telemetry/pr-state";
import { ingestTokens, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { DAY, repositoryId, session } from "@kixel-ai/quest-server/test/seed";

const TOKEN = "ingest-token";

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

/** The writers the server records for each of WIDGET's PRs `numbers`. */
const writersOf = async (...numbers: number[]) =>
	(await prState({ pulls: numbers.map((number) => ({ repositoryId: WIDGET, number })) }, { env, fetch })).writers;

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
	await insert(db, "app_repositories", [
		{ repository_id: WIDGET, installation: 1, admitted: true, at: "2000-01-01T00:00:00Z" },
	]);
	const digest = createHash("sha256").update(TOKEN).digest("hex");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: {
				readonly: clickhouse.reader,
				tokens: tokenDigests(createHash("sha256").update("query").digest("hex")),
			},
			ingest: {
				db: clickhouse.db,
				tokens: ingestTokens(`kixelated:1@workstation=${digest}`),
				canPush: async () => true,
				oidc: null,
				now: Date.now,
			},
		}),
	});
	env = { QUEST_INGEST_URL: server.url.origin, QUEST_INGEST_TOKEN: TOKEN };
});

afterAll(async () => {
	await server?.stop(true);
});

test("a PR's writers are every model its writing sessions spent on, with its first armed session's arm", async () => {
	const [five, six, seven, eight] = await writersOf(5, 6, 7, 8);
	const sol = (cost: number) => ({ model: "gpt-6.2-sol", cost });
	expect(five).toMatchObject({ arm: "B", cohort: "m-backup-writer" });
	expect(five!.models).toHaveLength(2);
	expect(five!.models).toEqual(expect.arrayContaining([{ model: "claude-opus-5-5", cost: 4 }, sol(3)]));
	// The recorded arm survives for attribution but no longer overrides the iterate's size ladder.
	expect(iterateWriters("M", five!)).toEqual({ arm: null, cohort: null, models: WRITERS.M });
	expect(six).toEqual({ models: [sol(4)], arm: null, cohort: null });
	expect(seven).toEqual({ models: [], arm: null, cohort: null });
	expect(eight).toEqual({ models: [], arm: "B", cohort: "m-backup-writer" });
});

test("a renamed repository's PR keeps the writers posted under its former name", async () => {
	const [nine] = await writersOf(9);
	expect(nine).toMatchObject({ arm: null, cohort: null });
	expect(nine!.models.map(({ model }) => model).sort()).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
});
