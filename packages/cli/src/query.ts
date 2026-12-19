// `quest query`: one read-only SQL statement against the visibility server's ClickHouse, through its `/api/query`.

import { join } from "node:path";

import { QUERY_LIMIT, QUERY_PATH, type QueryFormat } from "@kixel-ai/quest-core/core";

import { type Target, configDirectory, httpsOrigin, readTarget } from "./user-config";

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

/** The query endpoint was unreachable or returned HTTP 5xx. */
export class QueryUnavailableError extends Error {
	readonly summary: string;

	constructor(summary: string, detail?: string) {
		super(detail === undefined ? summary : `${summary}: ${detail}`);
		this.summary = summary;
	}
}

/**
 * The visibility server's origin, failing when unset or on one that would send the token in clear. There is no
 * default: until the server is cut over, kixel.quest serves no /api/query.
 */
export function serverUrl(env: NodeJS.ProcessEnv): string {
	const named = env[SERVER_URL]?.trim();
	if (!named) throw new Error(`${SERVER_URL} is not set; it names the visibility server's origin`);
	return httpsOrigin(SERVER_URL, named);
}

/** Where this host's query server and read-only token live when the environment holds no query token. */
export function queryPath(env: NodeJS.ProcessEnv): string {
	return join(configDirectory(env), "query.json");
}

/**
 * The server to query and the read-only token for it: both from `env` when it holds the token (which then needs the URL
 * there too), else both from `query.json`, so an ingest URL in `env` never pairs with the file's token.
 */
export function queryTarget(env: NodeJS.ProcessEnv): Target {
	const token = env[QUERY_TOKEN]?.trim();
	if (token) return { url: serverUrl(env), token };
	const path = queryPath(env);
	const file = readTarget(path);
	if (file === null)
		throw new Error(
			`${QUERY_TOKEN} is not set and ${path} does not exist; either holds the token for ${QUERY_PATH}`,
		);
	return file;
}

/** Whether this host holds a query token, in `env` or `query.json`, as {@link queryTarget} reads it. */
export function queryConfigured(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env[QUERY_TOKEN]?.trim()) || readTarget(queryPath(env)) !== null;
}

/** Only automatic review lookups may proceed without the warehouse during an outage. */
export async function reviewQuery(
	sql: string,
	deps: QueryDependencies & { warn?: (line: string) => void },
): Promise<string> {
	if (!queryConfigured(deps.env)) return "";
	try {
		return await query(sql, "json", deps);
	} catch (error) {
		if (!(error instanceof QueryUnavailableError)) throw error;
		(deps.warn ?? console.warn)(
			`${error.summary}. Using local review history only. Remote writers or checkpoints may be missing.`,
		);
		return "";
	}
}

/** Run `sql` on the server and return its output in `format`, failing with the server's reason when refused. */
export async function query(sql: string, format: QueryFormat, deps: QueryDependencies): Promise<string> {
	if (sql.trim() === "") throw new Error("the SQL is empty");
	if (Buffer.byteLength(sql) > QUERY_LIMIT) throw new Error(`the SQL is longer than ${QUERY_LIMIT} bytes`);
	const { url, token } = queryTarget(deps.env);
	const endpoint = `${url}${QUERY_PATH}?format=${format}`;
	const headers = new Headers({
		Authorization: `Bearer ${token}`,
		"Content-Type": "text/plain; charset=utf-8",
		"User-Agent": "quest",
	});
	const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
	const unavailable = (error: unknown): never => {
		throw new QueryUnavailableError(`${endpoint} failed: ${describe(error)}`);
	};
	let response: Response;
	try {
		response = await deps.fetch(endpoint, {
			method: "POST",
			// Keep the token on this origin and report a redirect's HTTP status.
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT),
			headers,
			body: sql,
		});
	} catch (error) {
		return unavailable(error);
	}
	if (response.ok) return response.text().catch(unavailable);
	const summary = `${endpoint} answered HTTP ${response.status}`;
	const detail = (await response.text().catch(describe)).trim().slice(0, 2000);
	if (response.status >= 500 && response.status < 600) throw new QueryUnavailableError(summary, detail);
	throw new Error(`${summary}: ${detail}`);
}
