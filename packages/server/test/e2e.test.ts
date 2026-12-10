// The whole pipeline in one pass: the canonical payloads server-skew varies per enum value, posted through the
// CLI's own clients where one posts a whole body, then HTTP, the real routes, live migrations and curated views, read
// back with `quest query`'s client as the read-only user, so a sender, parser, schema, auth, or view that drifts from
// the rest fails here before it deploys.

import { createHash } from "node:crypto";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { INGEST, QUERY_PATH } from "@kixel-ai/quest-core/core";

import { queueReporter } from "../../cli/src/land-events";
import { QUERY_TOKEN, SERVER_URL, query as questQuery } from "../../cli/src/query";
import { sendReviews } from "../../cli/src/review-record";
import { postIngest } from "../../cli/src/send";
import { INGEST_TOKEN, INGEST_URL } from "../../cli/src/tokens";
import { ingestTokens, tokenDigests } from "../src/auth";
import { type Connection, insert } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { type Endpoint, PATHS } from "../src/wire";
import { startClickHouse, type TestServer } from "./clickhouse";
import { NOW, CANONICAL, REPOSITORY_ID } from "./wire";

const INGEST_SECRET = "laptop-token";
const QUERY_SECRET = "query-token";
const CACHE_SECRET = "cache-token";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let clickhouse: TestServer;
let db: Connection;
let server: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	db = { ...clickhouse.admin, database: DATABASE };
	await clickhouse.phase("migrate", () => migrate(clickhouse.admin, "reader-secret"));
	// The payloads' repository, admitted under the ID they carry, as the App's seed records one.
	const at = "2000-01-01T00:00:00Z";
	await insert(db, "repository_names", [
		{ repository_id: REPOSITORY_ID, name: "kixel-ai/quest", at, source: "seed" },
	]);
	await insert(db, "app_repositories", [{ repository_id: REPOSITORY_ID, installation: 1, admitted: true, at }]);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: {
				readonly: {
					url: clickhouse.admin.url,
					user: READONLY_USER,
					password: "reader-secret",
					database: DATABASE,
				},
				tokens: tokenDigests(digest(QUERY_SECRET)),
			},
			ingest: {
				db,
				tokens: ingestTokens(`kixelated:1@laptop=${digest(INGEST_SECRET)}`),
				taskCacheTokens: tokenDigests(digest(CACHE_SECRET)),
				oidc: null,
				now: () => NOW,
			},
		}),
	});
	origin = server.url.origin;
});

afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

const post = (endpoint: Endpoint, body: unknown, token: string) =>
	fetch(origin + PATHS[endpoint], {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

/** Rows `sql` returns through `quest query`, as the read-only user with the query token. */
async function read<T = Record<string, unknown>>(sql: string, token = QUERY_SECRET): Promise<T[]> {
	const env = { [SERVER_URL]: origin, [QUERY_TOKEN]: token };
	const text = await questQuery(sql, "json", { env, fetch });
	return text
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as T);
}

test("every payload lands through the CLI's clients and the server, and reads back through quest query", async () => {
	const deps = { fetch, now: () => NOW, sleep: async () => {} };
	// The CLI's own clients, each posting a whole body as its sender builds one.
	for (const upload of CANONICAL.records) {
		const { response, oversized, refused } = await postIngest(
			fetch,
			origin + INGEST.records.path,
			INGEST_SECRET,
			upload,
		);
		expect({ status: response?.status, oversized, refused }).toEqual({
			status: 200,
			oversized: 0,
			refused: undefined,
		});
	}
	for (const upload of CANONICAL.reviews)
		expect(await sendReviews(`${origin}/ingest`, INGEST_SECRET, deps, upload)).toBeNull();
	// The reporter posts in the background, once it has the repository's ID, so its fetch hands the response back.
	const answered = Promise.withResolvers<{ status: number; body: unknown }>();
	const report = queueReporter(
		"kixel-ai/quest",
		async () => REPOSITORY_ID,
		"main",
		{ [INGEST_URL]: origin, [INGEST_TOKEN]: INGEST_SECRET },
		{
			fetch: (async (url: string, init: RequestInit) => {
				const response = await fetch(url, init).catch((error: unknown) => {
					answered.reject(error);
					throw error;
				});
				answered.resolve({ status: response.status, body: await response.clone().json() });
				return response;
			}) as typeof fetch,
			now: () => NOW,
			warn: (line) => answered.reject(new Error(line)),
		},
	);
	report!(9, "9".repeat(40), "landed");
	expect(await answered.promise).toEqual({
		status: 200,
		body: { rows: { queue_events: 1 } },
	});
	// The rest, whose senders post from a pass over host state, as their canonical bodies.
	const direct = ["decisions", "quota", "heartbeats", "ci", "queue", "host-metrics"] as const;
	for (const endpoint of direct)
		for (const body of CANONICAL[endpoint]) {
			const response = await post(endpoint, body, INGEST_SECRET);
			expect({ endpoint, status: response.status, body: await response.text() }).toMatchObject({
				endpoint,
				status: 200,
			});
		}
	for (const event of CANONICAL["task-cache"])
		expect((await post("task-cache", event, CACHE_SECRET)).status).toBe(204);
	// No sender posts transcripts yet (wire.ts's `Unposted`), so the endpoint lands a chunk of its own.
	const transcript = {
		repositoryId: REPOSITORY_ID,
		repository: "kixel-ai/quest",
		harness: "claude",
		session: "s1",
		file: "s1.jsonl",
		offset: 0,
		text: '{"type":"user"}\n{"type":"assistant","text":"é"}\n',
	};
	expect((await post("transcripts", transcript, INGEST_SECRET)).status).toBe(200);

	// The dashboard's ui_* views window on the wall clock, and the payloads date from NOW, so windowed reads use tables.
	expect(await read("SELECT session, host, rules_version FROM v_sessions ORDER BY session")).toEqual([
		{ session: "s1", host: "laptop", rules_version: "v0.37.0" },
		{ session: "s2", host: "laptop", rules_version: "unknown" },
	]);
	expect(await read("SELECT number, session, seat FROM v_review_rounds ORDER BY number")).toEqual([
		{ number: 7, session: "r1", seat: "pick" },
		{ number: 8, session: "r2", seat: "shadow" },
	]);
	// The second run's finding has no outcome yet.
	expect(await read("SELECT session, outcome FROM v_finding_outcomes ORDER BY session")).toEqual([
		{ session: "r1", outcome: "fixed" },
		{ session: "r2", outcome: "" },
	]);
	expect(await read("SELECT number, title, answer FROM decisions ORDER BY session")).toEqual([
		{ number: 7, title: "Pick the wire table", answer: "agreed" },
		{ number: null, title: "Name the module", answer: null },
	]);
	expect(await read("SELECT resource, used FROM quota_samples ORDER BY resource")).toEqual([
		{ resource: "core", used: 10 },
		{ resource: "graphql", used: 0 },
	]);
	expect(await read("SELECT host, ended FROM heartbeats")).toEqual([
		{ host: "laptop", ended: CANONICAL.heartbeats[0].ended },
	]);
	expect(await read("SELECT run_id, status FROM ci_runs")).toEqual([{ run_id: 1, status: "success" }]);
	expect(await read("SELECT test, status FROM junit_results")).toEqual([{ test: "x", status: "failed" }]);
	expect(await read("SELECT number, state FROM queue_events ORDER BY number")).toEqual([
		{ number: 7, state: "landed" },
		{ number: 9, state: "landed" },
	]);
	expect(await read("SELECT context, exit FROM v_host_gate_runs ORDER BY context")).toEqual([
		{ context: "agent", exit: 0 },
		{ context: "manual", exit: 1 },
	]);
	expect(await read("SELECT session, byte_offset, line, host FROM transcripts ORDER BY byte_offset")).toEqual([
		{ session: "s1", byte_offset: 0, line: '{"type":"user"}', host: "laptop" },
		{ session: "s1", byte_offset: 16, line: '{"type":"assistant","text":"é"}', host: "laptop" },
	]);
	expect(await read("SELECT task, lookups, hits FROM task_cache_events ORDER BY task")).toEqual([
		{ task: "test", lookups: 1, hits: 1 },
		{ task: "tsc", lookups: 1, hits: 0 },
	]);
});

test("every curated view runs as the read-only user over the landed rows", async () => {
	const views = await read<{ name: string; query: string }>(
		`SELECT name, as_select AS query FROM system.tables
		WHERE database = currentDatabase() AND engine = 'View' AND match(name, '^(v|ui)_') ORDER BY name`,
	);
	expect(views.length).toBeGreaterThan(50);
	const failures: string[] = [];
	for (const { name, query } of views) {
		// A parameterized view takes each of its parameters; every one the schema has is a Bool.
		const params = [
			...new Set([...query.matchAll(/\{(\w+):(\w+)\}/g)].map(([, param, type]) => `${param}:${type}`)),
		];
		const unknown = params.filter((param) => !param.endsWith(":Bool"));
		if (unknown.length > 0)
			throw new Error(`${name} takes parameters this test cannot fill: ${unknown.join(", ")}`);
		const args = params.map((param) => `${param.split(":")[0]} = true`).join(", ");
		try {
			await read(`SELECT * FROM ${name}${params.length > 0 ? `(${args})` : ""} LIMIT 1`);
		} catch (error) {
			failures.push(`${name}: ${(error as Error).message.split("\n")[0]}`);
		}
	}
	expect(failures).toEqual([]);
});

test("each endpoint refuses a token issued for another", async () => {
	expect((await post("records", CANONICAL.records[0], "not-a-token")).status).toBe(401);
	expect((await post("records", CANONICAL.records[0], CACHE_SECRET)).status).toBe(401);
	expect((await post("task-cache", CANONICAL["task-cache"][0], INGEST_SECRET)).status).toBe(401);
	expect((await post("records", CANONICAL.records[0], QUERY_SECRET)).status).toBe(401);
	await expect(read("SELECT 1", INGEST_SECRET)).rejects.toThrow(`${QUERY_PATH}?format=json answered HTTP 401`);
});
