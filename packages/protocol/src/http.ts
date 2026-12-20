// Request and response helpers shared by the CLI and server.

/** The body as bytes, or null once it passes `limit` bytes, read no further than that. */
export async function boundedBytes(request: Request | Response, limit: number): Promise<Uint8Array | null> {
	if (Number(request.headers.get("Content-Length") ?? 0) > limit) return null;
	if (request.body === null) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of request.body) {
		size += chunk.byteLength;
		if (size > limit) return null;
		chunks.push(chunk);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

/** Decode a bounded body as UTF-8. */
export async function bounded(request: Request | Response, limit: number): Promise<string | null> {
	const body = await boundedBytes(request, limit);
	return body === null ? null : new TextDecoder().decode(body);
}

/** A plain-text response. */
export const text = (status: number, body: string, headers: Record<string, string> = {}): Response =>
	new Response(`${body}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

/** A JSON response. */
export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
