// Rows bound to one statement as JSON, which SQL expands, so a write costs a handful of statements however many rows
// it holds.

/**
 * The most JSON one statement binds. D1 caps a bound value at 2 MB and a batch's statements in number, so rows go in
 * as JSON arrays this size, each expanded in SQL, and an upload costs a handful of statements per chunk.
 */
const CHUNK = 512 * 1024;

/** The most bytes D1 takes in one bound value, or stores in one row. */
const VALUE = 2_000_000;

/** Whether a row as JSON `text` fits one bound value, in the brackets a row alone is bound in. */
export const fits = (text: string) =>
	// A character is at most three bytes of UTF-8, so most need no count.
	text.length * 3 + 2 <= VALUE || new TextEncoder().encode(text).length + 2 <= VALUE;

/** `rows` as JSON arrays, each under `CHUNK` unless one row alone is larger. Throws for a row D1 could not take. */
export function chunks(rows: unknown[]): string[] {
	const out: string[] = [];
	let part: string[] = [];
	let size = 0;
	for (const row of rows) {
		const text = JSON.stringify(row);
		if (!fits(text)) throw new Error("One row is over the 2 MB a database row holds.");
		if (part.length > 0 && size + text.length > CHUNK) {
			out.push(`[${part.join(",")}]`);
			part = [];
			size = 0;
		}
		part.push(text);
		size += text.length + 1;
	}
	if (part.length > 0) out.push(`[${part.join(",")}]`);
	return out;
}
