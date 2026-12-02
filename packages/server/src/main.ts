// The kixel.quest visibility server: migrates ClickHouse on start, then serves the dashboard, `/ingest/*`, and `/api/query`.
//
// Environment:
// - CLICKHOUSE_URL: ClickHouse's HTTP interface (default http://127.0.0.1:8123)
// - CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: a user with DDL, insert, and access-management rights (default user `default`)
// - CLICKHOUSE_RO_PASSWORD: the password migrations give the read-only `quest_ro` user
// - QUEST_QUERY_TOKEN_SHA256: comma-separated hex SHA-256 digests of the bearer tokens `/api/query` accepts
// - QUEST_INGEST_TOKEN_SHA256: comma-separated `person@host=<hex SHA-256>` entries naming each ingest token's holder
// - QUEST_OIDC_OWNERS: comma-separated GitHub owners whose Actions jobs may post to `/ingest/ci` with an OIDC token;
//   unset, `/ingest/ci` takes ingest tokens alone
// - CF_ACCESS_TEAM, CF_ACCESS_AUD: configure both to serve dashboards (team name and Access application audience)
// - HOST, PORT: where to listen (default 127.0.0.1:8080)

import { INGEST, QUERY_PATH } from "@kixel-ai/quest-core/core";

import { ingestTokens, tokenDigests } from "./auth";
import { type Connection } from "./clickhouse";
import { type IngestConfig, handleIngest, isIngest } from "./ingest";
import { DATABASE, READONLY_USER, migrate } from "./migrate";
import { verifier } from "./oidc";
import { type QueryConfig, handleQuery } from "./query";

import { access } from "./ui/access";
import { dashboard } from "./ui/app";

const required = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set`);
	return value;
};

/** What the server's routes need. */
export interface Config {
	query: QueryConfig;
	ingest: IngestConfig;
	access?: (request: Request) => Promise<boolean>;
}

/** The server's routes. */
export function routes(config: Config): (request: Request) => Promise<Response> {
	const ui = config.access && dashboard(config.query.readonly, config.access);
	return async (request) => {
		const path = new URL(request.url).pathname;
		if (path === QUERY_PATH) return handleQuery(request, config.query);
		if (isIngest(path)) return handleIngest(request, path, config.ingest);
		return ui ? ui.fetch(request) : new Response("not found\n", { status: 404 });
	};
}

/** Parse a comma-separated list of GitHub owners, lowercased. */
export function owners(list: string): string[] {
	const names = list
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name !== "");
	for (const name of names)
		if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(name)) throw new Error(`${name} is not a GitHub owner`);
	return names;
}

if (import.meta.main) {
	const url = process.env.CLICKHOUSE_URL || "http://127.0.0.1:8123";
	const admin: Connection = {
		url,
		user: process.env.CLICKHOUSE_USER || "default",
		password: process.env.CLICKHOUSE_PASSWORD ?? "",
	};
	const readonlyPassword = required("CLICKHOUSE_RO_PASSWORD");
	const queryTokens = tokenDigests(required("QUEST_QUERY_TOKEN_SHA256"));
	const tokens = ingestTokens(required("QUEST_INGEST_TOKEN_SHA256"));
	const oidcOwners = owners(process.env.QUEST_OIDC_OWNERS ?? "");
	const verifyAccess =
		process.env.CF_ACCESS_TEAM === undefined && process.env.CF_ACCESS_AUD === undefined
			? undefined
			: access(required("CF_ACCESS_TEAM"), required("CF_ACCESS_AUD"));
	const { applied } = await migrate(admin, readonlyPassword);
	console.log(applied.length === 0 ? "schema is current" : `applied migrations ${applied.join(", ")}`);
	const server = Bun.serve({
		hostname: process.env.HOST || "127.0.0.1",
		port: Number(process.env.PORT || 8080),
		// A query's response waits for its end (up to query.ts's 20 s budget), past Bun's 10 s idle default.
		idleTimeout: 30,
		// Each handler bounds its own body; this only stops Bun buffering more than the largest takes.
		maxRequestBodySize: Math.max(...Object.values(INGEST).map((e) => e.limit)),
		fetch: routes({
			access: verifyAccess,
			query: {
				readonly: { url, user: READONLY_USER, password: readonlyPassword, database: DATABASE },
				tokens: queryTokens,
			},
			ingest: {
				db: { ...admin, database: DATABASE },
				tokens,
				oidc: oidcOwners.length === 0 ? null : { verify: verifier(), owners: oidcOwners },
				now: Date.now,
			},
		}),
	});
	console.log(`listening on ${server.url}`);
}
