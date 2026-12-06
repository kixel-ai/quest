// `quest query`: one read-only SQL statement against the visibility server's ClickHouse, through its `/api/query`.

import {
	QUERY_LIMIT,
	QUERY_PATH,
	type QueryFormat,
} from "@kixel-ai/quest-core/core";

/** The variable naming the visibility server's origin, which ingest posts share. */
export const SERVER_URL = "QUEST_INGEST_URL";
/** The variable holding the read-only query token. */
export const QUERY_TOKEN = "QUEST_QUERY_TOKEN";

const TIMEOUT = 30_000;

/**
 * What `quest query --schema` runs: every table and view in the schema with its columns, views first, each table's
 * description on its first column and each column's on its own.
 */
export const SCHEMA_SQL = `SELECT
	c.table AS table,
	c.name AS column,
	c.type AS type,
	if(c.position = 1, t.comment, '') AS table_comment,
	c.comment AS comment
FROM system.columns AS c
INNER JOIN system.tables AS t ON t.database = c.database AND t.name = c.table
WHERE c.database = currentDatabase() AND c.table != 'schema_migrations' AND NOT startsWith(c.table, '.inner')
ORDER BY startsWith(c.table, 'v_') DESC, c.table, c.position`;

/** What a query needs from its host. */
export interface QueryDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
}

/**
 * The visibility server's origin, failing when unset or on one that would send the token in clear. There is no
 * default: until the server is cut over, kixel.quest serves no /api/query.
 */
export function serverUrl(env: NodeJS.ProcessEnv): string {
	const named = env[SERVER_URL];
	if (!named)
		throw new Error(
			`${SERVER_URL} is not set; it names the visibility server's origin`,
		);
	let url: URL;
	try {
		url = new URL(named);
	} catch {
		throw new Error(`${SERVER_URL}: ${named} is not a URL`);
	}
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
		throw new Error(`${SERVER_URL}: ${named} is not an HTTPS URL`);
	if (
		url.pathname !== "/" ||
		url.search ||
		url.hash ||
		url.username ||
		url.password
	)
		throw new Error(
			`${SERVER_URL}: ${named} is not an origin, such as https://kixel.quest`,
		);
	return url.origin;
}

/** Run `sql` on the server and return its output in `format`, failing with the server's reason when refused. */
export async function query(
	sql: string,
	format: QueryFormat,
	deps: QueryDependencies,
): Promise<string> {
	if (sql.trim() === "") throw new Error("the SQL is empty");
	if (Buffer.byteLength(sql) > QUERY_LIMIT)
		throw new Error(`the SQL is longer than ${QUERY_LIMIT} bytes`);
	const token = deps.env[QUERY_TOKEN];
	if (!token)
		throw new Error(
			`${QUERY_TOKEN} is not set; it holds the read-only token for ${QUERY_PATH}`,
		);
	const endpoint = `${serverUrl(deps.env)}${QUERY_PATH}?format=${format}`;
	let response: Response;
	let body: string;
	try {
		response = await deps.fetch(endpoint, {
			method: "POST",
			// The request carries the token, which is this server's alone, so it follows no redirect elsewhere.
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT),
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "text/plain; charset=utf-8",
				"User-Agent": "quest",
			},
			body: sql,
		});
		body = await response.text();
	} catch (error) {
		throw new Error(
			`${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!response.ok)
		throw new Error(
			`${endpoint} answered HTTP ${response.status}: ${body.trim().slice(0, 2000)}`,
		);
	return body;
}
