import { type Connection, send } from "./shared/clickhouse";

/** Run a read-only query to `JSONEachRow` rows, failing on any refusal. */
export async function select<T>(
	readonly: Connection,
	sql: string,
	params: Record<string, string>,
	signal: AbortSignal,
): Promise<T[]> {
	const response = await send(
		readonly,
		sql,
		{ default_format: "JSONEachRow", wait_end_of_query: "1", ...params },
		signal,
	);
	const body = await response.text();
	if (!response.ok) throw new Error(`ClickHouse answered HTTP ${response.status}: ${body.trim().slice(0, 500)}`);
	return body
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as T);
}
