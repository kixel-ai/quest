// The read-only SQL endpoint `quest query` posts to and the server serves, so both name its path and formats alike.

/** The endpoint's path on the visibility server. */
export const QUERY_PATH = "/api/query";

/** The output formats it answers in: tab-separated with a header row, one JSON object per line, or a Markdown table. */
export const QUERY_FORMATS = ["tsv", "json", "markdown"] as const;
export type QueryFormat = (typeof QUERY_FORMATS)[number];

/** The longest SQL text it accepts, in bytes. */
export const QUERY_LIMIT = 64 * 1024;
