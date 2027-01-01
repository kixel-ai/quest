// A minimal client for ClickHouse's HTTP interface: one statement per request, credentials in headers.

/** Where and as whom to reach ClickHouse. */
export interface Connection {
	/** The HTTP interface's base URL, such as `http://127.0.0.1:8123`. */
	url: string;
	user: string;
	password: string;
	/** The database unqualified names resolve in; omitted for statements that create it. */
	database?: string;
	/** Optional lifetime of a batch, including reading the response. */
	signal?: AbortSignal;
	/** How long each statement without a `signal` may take, in ms; unset, it may take forever. */
	timeout?: number;
}

/** How long the server lets a statement, or a request's statements together, take: under Bun's idle timeout (src/main.ts). */
export const STATEMENT_TIMEOUT = 20_000;

/** `connection` with its `timeout` covering every statement from now on together, so a request's writes share it. */
export function budgeted(connection: Connection): Connection {
	if (connection.timeout === undefined) return connection;
	return { ...connection, signal: AbortSignal.timeout(connection.timeout) };
}

/** A statement ClickHouse refused, with its HTTP status and ClickHouse's own error text. */
export class ClickHouseError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
	) {
		super(`ClickHouse answered HTTP ${status}: ${body.trim()}`);
	}
}

/** An `Array(String)` query parameter. */
export function stringArray(values: Iterable<string>): string {
	return `[${[...values].map((value) => `'${value.replace(/[\\']/g, "\\$&")}'`).join(",")}]`;
}

/** Send SQL or a multipart query with external tables. The caller must consume the response. */
export async function send(
	connection: Connection,
	sql: string | FormData,
	params: Record<string, string> = {},
	signal?: AbortSignal,
): Promise<Response> {
	const url = new URL(connection.url);
	if (connection.database !== undefined) url.searchParams.set("database", connection.database);
	for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
	return fetch(url, {
		method: "POST",
		headers: { "X-ClickHouse-User": connection.user, "X-ClickHouse-Key": connection.password },
		body: sql,
		signal:
			signal ??
			connection.signal ??
			(connection.timeout === undefined ? undefined : AbortSignal.timeout(connection.timeout)),
	});
}

/** Run one statement, failing on a refusal; returns the response body. */
export async function exec(
	connection: Connection,
	sql: string | FormData,
	params: Record<string, string> = {},
): Promise<string> {
	// Without `wait_end_of_query`, an error after the first block arrives under HTTP 200.
	const response = await send(connection, sql, { wait_end_of_query: "1", ...params });
	const body = await response.text();
	if (!response.ok) throw new ClickHouseError(response.status, body);
	return body;
}

/** Run a query, parsing its `JSONEachRow` output. */
export async function rows<T = Record<string, unknown>>(
	connection: Connection,
	sql: string | FormData,
	params: Record<string, string> = {},
): Promise<T[]> {
	const body = await exec(connection, sql, { default_format: "JSONEachRow", ...params });
	return body
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as T);
}

/** Insert `values` as `JSONEachRow`, by default sharing an acknowledged server-side batch with other posts. */
export async function insert(
	connection: Connection,
	table: string,
	values: Record<string, unknown>[],
	/** Pass false to create a separate part immediately. */
	buffered = true,
): Promise<void> {
	if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error(`not a table name: ${table}`);
	const body = values.map((value) => JSON.stringify(value)).join("\n");
	// ISO 8601 instants need best-effort parsing. Even buffered writes must be visible when the insert returns.
	// A field the table lacks fails the insert, so a mapper/table mismatch cannot store a partial row.
	await exec(connection, `INSERT INTO ${table} FORMAT JSONEachRow\n${body}`, {
		date_time_input_format: "best_effort",
		input_format_skip_unknown_fields: "0",
		async_insert: buffered ? "1" : "0",
		wait_for_async_insert: "1",
	});
}
