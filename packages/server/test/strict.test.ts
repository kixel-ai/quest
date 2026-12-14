// A writer whose rows name a column its table lacks, as a mapper that drifted from the schema would, fails loud on every
// write path rather than storing the rest of the row: each test drops a column its path writes, then drives the path.

import { createHash, createHmac } from "node:crypto";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { tokenDigests, ingestTokens } from "../src/auth";
import { clickhouseSink } from "../src/backfill";
import { ClickHouseError, type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { DATABASE } from "../src/migrate";
import { PATHS } from "../src/wire";
import { sharedClickHouse } from "./clickhouse";
import { pull, repositoryId, sha } from "./seed";
import { CANONICAL, NOW } from "./wire";

const INGEST = "ingest-token";
const CACHE = "cache-token";
const SECRET = "webhook-secret";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let admin: Omit<Connection, "database">;
let db: Connection;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	({ admin } = await sharedClickHouse());
	// Copy the migrated definitions so dropping columns cannot change another file's schema.
	await exec(admin, "CREATE DATABASE strict");
	db = { ...admin, database: "strict" };
	for (const table of [
		"pulls",
		"decisions",
		"task_cache_events",
		"repository_names",
		"pull_events",
		"quota_requests",
	])
		await exec(db, `CREATE TABLE ${table} AS ${DATABASE}.${table}`);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		// A delivery the server fails to apply answers 500, as GitHub sees it.
		error: () => new Response(null, { status: 500 }),
		...routes({
			query: { readonly: db, tokens: [] },
			ingest: {
				db,
				tokens: ingestTokens(`kixelated:1@laptop=${digest(INGEST)}`),
				taskCacheTokens: tokenDigests(digest(CACHE)),
				oidc: null,
				now: () => NOW,
			},
			webhook: {
				db,
				secret: SECRET,
				seed: async () => {},
				resolve: async () => null,
				culprits: () => {},
				queued: async () => new Set<number>(),
				tagCommit: async () => {
					throw new Error("unexpected release");
				},
				onRef: async () => {},
			},
		}),
	});
});

afterAll(async () => {
	await server?.stop(true);
	if (admin) await exec(admin, "DROP DATABASE IF EXISTS strict");
});

const count = async (table: string) =>
	(await rows<{ n: number }>(db, `SELECT toUInt32(count()) AS n FROM ${table}`))[0]!.n;

/** Drop `column` from `table`, so writers that still send it drift from the schema. */
const drop = (table: string, column: string) => exec(db, `ALTER TABLE ${table} DROP COLUMN ${column}`);

const post = (path: string, token: string, body: unknown) =>
	fetch(new URL(path, server.url), {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

test("an insert refuses a field its table lacks, plain or buffered, and stores nothing, but omitted columns default", async () => {
	for (const buffered of [false, true]) {
		const row = { ...pull({ repository: "strict/a", number: buffered ? 2 : 1 }), unknown_field: 1 };
		const error = await insert(db, "pulls", [row], buffered).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ClickHouseError);
		expect((error as ClickHouseError).body).toContain("unknown_field");
	}
	expect(await count("pulls")).toBe(0);
	// `pulls` defaults `ingested_at`, `body`, and the rest a sender may leave out.
	await insert(db, "pulls", [{ repository: "strict/a", repository_id: repositoryId("strict/a"), number: 3 }]);
	await insert(db, "pulls", [{ repository: "strict/a", repository_id: repositoryId("strict/a"), number: 4 }], true);
	expect(await rows(db, "SELECT number, body FROM pulls ORDER BY number")).toEqual([
		{ number: 3, body: "" },
		{ number: 4, body: "" },
	]);
});

test("sync ingest answers 502 to a mapped column its table lacks and stores none of the row", async () => {
	await drop("decisions", "title");
	const response = await post(PATHS.decisions, INGEST, CANONICAL.decisions[0]);
	expect(response.status).toBe(502);
	expect(await count("decisions")).toBe(0);
});

test("a buffered cache event answers 502 to a column its table lacks and stores none of the row", async () => {
	await drop("task_cache_events", "saved_seconds");
	const response = await post(PATHS["task-cache"], CACHE, CANONICAL["task-cache"][0]);
	expect(response.status).toBe(502);
	expect(await count("task_cache_events")).toBe(0);
});

test("a webhook delivery fails so GitHub redelivers it when a column its rows carry is gone, storing none of the row", async () => {
	await drop("pull_events", "actor");
	const repository = { id: repositoryId("strict/b"), full_name: "strict/b" };
	const at = "2026-01-01T00:00:00Z";
	const bytes = Buffer.from(
		JSON.stringify({
			action: "opened",
			repository,
			sender: { login: "actor" },
			installation: { id: 1 },
			pull_request: {
				number: 1,
				title: "t",
				state: "open",
				draft: false,
				head: { ref: "feature", sha: sha(1), repo: repository },
				base: { ref: "main", repo: { default_branch: "main" } },
				user: { login: "actor" },
				body: "",
				created_at: at,
				updated_at: at,
				merged_at: null,
				closed_at: null,
			},
		}),
	);
	const response = await fetch(new URL("/webhooks/github", server.url), {
		method: "POST",
		body: new Uint8Array(bytes),
		headers: {
			"x-github-delivery": "strict",
			"x-github-event": "pull_request",
			"x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(bytes).digest("hex")}`,
		},
	});
	expect(response.status).toBe(500);
	expect(await count("repository_names")).toBe(1);
	expect(await count("pull_events")).toBe(0);
});

test("the backfill sink fails its flush on a stamped column its table lacks and stores none of the batch", async () => {
	await drop("quota_requests", "partial");
	const sink = clickhouseSink(db);
	await sink.insert("quota_requests", [
		{
			person: "a",
			host: "h",
			hour: "2026-01-01T00:00:00Z",
			requests: 1,
			partial: false,
			ingested_at: "1990-01-01",
		},
	]);
	await expect(sink.flush()).rejects.toBeInstanceOf(ClickHouseError);
	expect(await count("quota_requests")).toBe(0);
});
