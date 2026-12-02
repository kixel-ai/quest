// The kixel.quest visibility server: migrates ClickHouse on start, then serves `/api/query`.
//
// Environment:
// - CLICKHOUSE_URL: ClickHouse's HTTP interface (default http://127.0.0.1:8123)
// - CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: a user with DDL and access-management rights (default user `default`)
// - CLICKHOUSE_RO_PASSWORD: the password migrations give the read-only `quest_ro` user
// - QUEST_QUERY_TOKEN_SHA256: comma-separated hex SHA-256 digests of the bearer tokens `/api/query` accepts
// - HOST, PORT: where to listen (default 127.0.0.1:8080)

import { QUERY_PATH } from "@kixel-ai/quest-core/core";

import { type Connection } from "./clickhouse";
import { DATABASE, READONLY_USER, migrate } from "./migrate";
import { type QueryConfig, handleQuery, tokenDigests } from "./query";

const required = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set`);
	return value;
};

/** The server's routes. */
export function routes(query: QueryConfig): (request: Request) => Promise<Response> {
	return async (request) => {
		const path = new URL(request.url).pathname;
		if (path === QUERY_PATH) return handleQuery(request, query);
		return new Response("not found\n", { status: 404 });
	};
}

if (import.meta.main) {
	const url = process.env.CLICKHOUSE_URL || "http://127.0.0.1:8123";
	const admin: Connection = {
		url,
		user: process.env.CLICKHOUSE_USER || "default",
		password: process.env.CLICKHOUSE_PASSWORD ?? "",
	};
	const readonlyPassword = required("CLICKHOUSE_RO_PASSWORD");
	const tokens = tokenDigests(required("QUEST_QUERY_TOKEN_SHA256"));
	const { applied } = await migrate(admin, readonlyPassword);
	console.log(applied.length === 0 ? "schema is current" : `applied migrations ${applied.join(", ")}`);
	const server = Bun.serve({
		hostname: process.env.HOST || "127.0.0.1",
		port: Number(process.env.PORT || 8080),
		// A query's response waits for its end (up to query.ts's 20 s budget), past Bun's 10 s idle default.
		idleTimeout: 30,
		fetch: routes({
			readonly: { url, user: READONLY_USER, password: readonlyPassword, database: DATABASE },
			tokens,
		}),
	});
	console.log(`listening on ${server.url}`);
}
