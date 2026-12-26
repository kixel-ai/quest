// `quest query`: read-only SQL against Kixel Quest's telemetry.

import { readFileSync } from "node:fs";
import { QUERY_FORMATS, type QueryFormat } from "@kixel-ai/quest-protocol/query";
import { Option } from "commander";
import { QUERY_TOKEN, SERVER_URL } from "../telemetry/variables";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest query`. */
export function registerQuery(cli: Cli): void {
	const { out, program, settle } = cli;
	program
		.command("query")
		.summary("Run read-only SQL against Kixel Quest's ClickHouse telemetry, spend, and quest/PR state")
		.description(
			`Run one read-only SQL statement on the server ${SERVER_URL} names, with the read-only token in ` +
				`${QUERY_TOKEN}, or with both from $XDG_CONFIG_HOME/quest/query.json when ${QUERY_TOKEN} is unset. ` +
				"Start from the curated v_* views, which --schema lists before the raw tables. Queries stop at 10 " +
				"seconds or 100,000 rows.\n\n" +
				"Exits 0 when done, 2 for invalid arguments, and 1 for other failures, such as a missing token or a " +
				"statement the server refuses.\n\n" +
				`${DOCS}/telemetry/query.md`,
		)
		.argument("[sql]", "The SQL statement, or - to read it from stdin")
		.option("--schema", "Print the tables and views and their columns instead of running SQL")
		.addOption(
			new Option("--format <format>", "Output format: tab-separated with a header row, JSON lines, or a Markdown table")
				.choices(QUERY_FORMATS)
				.default("tsv"),
		)
		.action(async (sql: string | undefined, options: { schema?: boolean; format: QueryFormat }) => {
			if (options.schema === true && sql !== undefined) throw new UsageError("give either SQL or --schema, not both");
			if (options.schema !== true && sql === undefined)
				throw new UsageError("give the SQL to run, - for stdin, or --schema");
			const { query, SCHEMA_SQL } = await import("../telemetry/query");
			const statement = options.schema === true ? SCHEMA_SQL : sql === "-" ? readFileSync(0, "utf8") : sql!;
			settle(query(statement, options.format, { env: process.env, fetch: globalThis.fetch }), (output) => {
				out.stdout(output.endsWith("\n") || output === "" ? output : `${output}\n`);
			});
		});
}
