// Telling this host's clock apart from a server's.

/**
 * How far ahead of this host's clock, `now`, the clock behind `response` runs, in milliseconds, as its `Date` header
 * says to the second; undefined when it carries none.
 */
export function clockOffset(response: Response, now: number): number | undefined {
	const date = Date.parse(response.headers.get("date") ?? "");
	return Number.isFinite(date) ? date - now : undefined;
}
