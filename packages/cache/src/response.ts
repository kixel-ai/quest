/** A JSON API response that intermediaries must never store. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
	});
}

/** A request body parsed as JSON by `parse`, else the refusal. */
export function parseJson<T>(text: string, parse: (value: unknown) => T): T | Response {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return json({ error: "Not JSON." }, 400);
	}
	try {
		return parse(value);
	} catch (err) {
		return json({ error: (err as Error).message }, 400);
	}
}

/**
 * Logs `context` and `error`'s message as one line, then the error for its stack: Workers Logs keeps an `Error`
 * argument's stack frames but drops its message.
 */
export function logError(context: string, error: unknown): void {
	console.error(`${context}: ${error instanceof Error ? error.message : String(error)}`, error);
}
