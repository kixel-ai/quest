import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { QUERY_LIMIT } from "@kixel-ai/quest-core/core";

import { SCHEMA_SQL, query } from "../../cli/src/query";
import { insert } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { handleQuery } from "../src/query";
import { ingestTokens, tokenDigests } from "../src/auth";
import { startClickHouse, type TestServer } from "./clickhouse";
import { session } from "./seed";

const TOKEN = "query-token";
const PASSWORD = "reader-secret";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let clickhouse: TestServer;
let server: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	await migrate(clickhouse.admin, PASSWORD);
	await insert({ ...clickhouse.admin, database: DATABASE }, "sessions", [
		session({ session: "a", cost: 1.5 }),
		session({ session: "b", cost: 2 }),
	]);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: routes({
			query: {
				readonly: { url: clickhouse.admin.url, user: READONLY_USER, password: PASSWORD, database: DATABASE },
				tokens: tokenDigests(`${digest("other")},${digest(TOKEN)}`),
			},
			// An ingest token is not a query token.
			ingest: {
				db: { ...clickhouse.admin, database: DATABASE },
				tokens: ingestTokens(`kixelated:1@workstation=${digest("ingest-token")}`),
				oidc: null,
				now: Date.now,
			},
		}),
	});
	origin = server.url.origin;
});

afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

const post = (sql: string, { token = TOKEN, format }: { token?: string | null; format?: string } = {}) =>
	fetch(`${origin}/api/query${format === undefined ? "" : `?format=${format}`}`, {
		method: "POST",
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		body: sql,
	});

const SQL = "SELECT session, cost FROM v_sessions ORDER BY session";

test("answers a token holder's query in each format", async () => {
	const tsv = await post(SQL);
	expect(tsv.status).toBe(200);
	expect(await tsv.text()).toBe("session\tcost\na\t1.5\nb\t2\n");
	const json = await post(SQL, { format: "json" });
	expect(await json.text()).toBe('{"session":"a","cost":1.5}\n{"session":"b","cost":2}\n');
	const markdown = await (await post(SQL, { format: "markdown" })).text();
	expect(markdown).toContain("| session | cost |");
	expect(markdown).toContain("| a | 1.5 |");
});

test("refuses a missing or wrong token, other methods, unknown formats, and empty or oversized SQL", async () => {
	expect((await post(SQL, { token: null })).status).toBe(401);
	expect((await post(SQL, { token: "wrong" })).status).toBe(401);
	expect((await post(SQL, { token: "ingest-token" })).status).toBe(401);
	expect((await fetch(`${origin}/api/query`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
	expect((await post(SQL, { format: "csv" })).status).toBe(400);
	expect((await post("  ")).status).toBe(400);
	expect((await post(`SELECT '${"x".repeat(QUERY_LIMIT)}'`)).status).toBe(413);
	expect((await fetch(`${origin}/elsewhere`)).status).toBe(404);
});

test("answers a query ClickHouse refuses with 400 and its reason, and an unreachable ClickHouse with 502", async () => {
	const bad = await post("SELECT nope FROM v_sessions");
	expect(bad.status).toBe(400);
	expect(await bad.text()).toContain("UNKNOWN_IDENTIFIER");
	const write = await post("INSERT INTO sessions (harness, session) VALUES ('x', 'y')");
	expect(write.status).toBe(400);
	expect(await write.text()).toMatch(/READONLY|ACCESS_DENIED/);
	const response = await handleQuery(
		new Request("http://server/api/query", {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: "SELECT 1",
		}),
		{
			readonly: { url: "http://127.0.0.1:1", user: READONLY_USER, password: PASSWORD, database: DATABASE },
			tokens: tokenDigests(digest(TOKEN)),
		},
	);
	expect(response.status).toBe(502);
});

test("quest query runs SQL and --schema through the server", async () => {
	const env = { QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN };
	expect(await query(SQL, "json", { env, fetch })).toBe('{"session":"a","cost":1.5}\n{"session":"b","cost":2}\n');
	const schema = (await query(SCHEMA_SQL, "json", { env, fetch }))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { table: string; column: string; table_comment: string; comment: string });
	// Views first, each table described on its first column, and the migration log left out.
	expect(schema[0]!.table.startsWith("v_")).toBe(true);
	expect(schema.some((row) => row.table === "schema_migrations")).toBe(false);
	const tables = new Set(schema.map((row) => row.table));
	for (const view of [
		"v_quests",
		"v_milestones",
		"v_burndown",
		"v_open_prs",
		"v_pr_cost",
		"v_model_cells",
		"v_escaped_bugs",
		"v_host_health",
	])
		expect(tables.has(view)).toBe(true);
	expect(schema.find((row) => row.table === "v_pr_cost")!.table_comment).toContain("## Caused by");
	expect(schema.find((row) => row.table === "v_breakages" && row.column === "repository")!.table_comment).toContain(
		"Escaped bugs",
	);
	expect(schema.find((row) => row.table === "sessions" && row.column === "pulls")!.comment).toContain("cost counts");
	await expect(query("SELECT nope", "tsv", { env, fetch })).rejects.toThrow(
		/answered HTTP 400: .*UNKNOWN_IDENTIFIER/,
	);
	await expect(query(SQL, "tsv", { env: { ...env, QUEST_QUERY_TOKEN: "wrong" }, fetch })).rejects.toThrow(
		/answered HTTP 401/,
	);
});

test("the quest binary prints a query's result and reads SQL from stdin", async () => {
	const root = join(import.meta.dir, "..", "..", "..");
	const bin = join(root, "packages", "cli", "src", "bin.ts");
	const env = { ...process.env, QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN };
	// Spawned asynchronously: this process serves the requests the child makes.
	const run = async (args: string[], input = "", childEnv = env) => {
		const child = Bun.spawn(
			[process.execPath, `--config=${join(root, "bunfig.toml")}`, "--no-env-file", bin, "query", ...args],
			{ cwd: tmpdir(), env: childEnv, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, status] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, status };
	};
	expect(await run([SQL])).toEqual({ stdout: "session\tcost\na\t1.5\nb\t2\n", stderr: "", status: 0 });
	expect((await run(["-", "--format", "json"], SQL)).stdout).toBe(
		'{"session":"a","cost":1.5}\n{"session":"b","cost":2}\n',
	);
	const refused = await run(["SELECT nope"]);
	expect(refused.status).toBe(1);
	expect(refused.stderr).toContain("UNKNOWN_IDENTIFIER");
	const unset = await run([SQL], "", { ...env, QUEST_INGEST_URL: "" });
	expect(unset.status).toBe(1);
	expect(unset.stderr).toContain("QUEST_INGEST_URL is not set");
});
