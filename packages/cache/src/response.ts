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
