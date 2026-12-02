// `POST /api/query`: runs one read-only SQL statement as ClickHouse's `quest_ro` user for a holder of a query token.
// The user's CONST settings profile (migrations/0007_readonly.sql) is what makes it read-only and bounded; this
// handler only authenticates, bounds the request, and picks the output format.

import { createHash, timingSafeEqual } from "node:crypto";

import { QUERY_FORMATS, QUERY_LIMIT, type QueryFormat } from "@kixel-ai/quest-core/core";

import { type Connection, send } from "./clickhouse";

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

/** Parse a comma-separated list of hex SHA-256 digests, failing on a malformed or empty list. */
export function tokenDigests(list: string): Buffer[] {
	const digests = list
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	if (digests.length === 0) throw new Error("no query token digests are configured");
	return digests.map((hex) => {
		if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("a query token digest is not 64 lowercase hex characters");
		return Buffer.from(hex, "hex");
	});
}

/** Whether `header` carries a bearer token whose digest is one of `tokens`, compared in constant time. */
function authorized(header: string | null, tokens: Buffer[]): boolean {
	const match = header === null ? null : /^Bearer (\S+)$/.exec(header);
	if (match === null) return false;
	const digest = createHash("sha256").update(match[1]!).digest();
	// Every digest is compared, so the time taken never says which one matched.
	return tokens.reduce((found, token) => timingSafeEqual(digest, token) || found, false);
}

/** The request body as text, or null once it passes `limit` bytes, read no further than that. */
async function bounded(request: Request, limit: number): Promise<string | null> {
	if (Number(request.headers.get("Content-Length") ?? 0) > limit) return null;
	if (request.body === null) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of request.body) {
		size += chunk.byteLength;
		if (size > limit) return null;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

const text = (status: number, body: string, headers: Record<string, string> = {}): Response =>
	new Response(`${body}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

/** Serve one `/api/query` request. */
export async function handleQuery(request: Request, config: QueryConfig): Promise<Response> {
	if (request.method !== "POST") return text(405, "use POST with the SQL as the body", { Allow: "POST" });
	if (!authorized(request.headers.get("Authorization"), config.tokens))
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
