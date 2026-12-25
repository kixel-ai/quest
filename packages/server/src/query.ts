// `POST /api/query`: runs one read-only SQL statement as ClickHouse's `quest_ro` user for a holder of a query token.
// The user's CONST settings profile (`readerStatements` in migrate.ts) is what makes it read-only and bounded; this
// handler only authenticates, bounds the request, and picks the output format.

import { bounded, text } from "@kixel-ai/quest-protocol/http";
import { QUERY_FORMATS, QUERY_LIMIT, type QueryFormat } from "@kixel-ai/quest-protocol/query";
import { bearer, match } from "./auth";
import { type Connection, send } from "./shared/clickhouse";

/** ClickHouse's name for each output format. */
const CLICKHOUSE_FORMATS: Record<QueryFormat, string> = {
	tsv: "TSVWithNames",
	json: "JSONEachRow",
	markdown: "Markdown",
};

/** How long a query may take end to end: the profile's 10 s execution limit, plus room to send its result. */
const TIMEOUT = 20_000;

/** What the handler needs. */
export interface QueryConfig {
	/** ClickHouse as the read-only user. */
	readonly: Connection;
	/** The SHA-256 digests of the bearer tokens it accepts. */
	tokens: Buffer[];
}

/** Serve one `/api/query` request. */
export async function handleQuery(request: Request, config: QueryConfig): Promise<Response> {
	if (request.method !== "POST") return text(405, "use POST with the SQL as the body", { Allow: "POST" });
	const token = bearer(request.headers.get("Authorization"));
	if (token === null || match(token, config.tokens) < 0)
		return text(401, "a valid query token is required as `Authorization: Bearer <token>`", {
			"WWW-Authenticate": "Bearer",
		});
	const format = new URL(request.url).searchParams.get("format") ?? "tsv";
	if (!(QUERY_FORMATS as readonly string[]).includes(format))
		return text(400, `format is one of ${QUERY_FORMATS.join(", ")}`);
	const sql = await bounded(request, QUERY_LIMIT);
	if (sql === null) return text(413, `the SQL is longer than ${QUERY_LIMIT} bytes`);
	if (sql.trim() === "") return text(400, "the body is the SQL to run, and it is empty");
	let response: Response;
	try {
		response = await send(
			config.readonly,
			sql,
			// Buffered whole, so an error partway through answers as an error rather than a truncated 200.
			{ default_format: CLICKHOUSE_FORMATS[format as QueryFormat], wait_end_of_query: "1" },
			AbortSignal.timeout(TIMEOUT),
		);
	} catch (error) {
		return text(502, `ClickHouse is unreachable: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!response.ok) {
		// ClickHouse names the query's own failures with an exception code, whatever HTTP status it picked.
		const query = response.headers.has("X-ClickHouse-Exception-Code");
		return text(query ? 400 : 502, (await response.text()).trim());
	}
	return new Response(response.body, {
		status: 200,
		headers: { "Content-Type": response.headers.get("Content-Type") ?? "text/plain; charset=utf-8" },
	});
}
