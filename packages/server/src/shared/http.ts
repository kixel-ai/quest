// Request and response helpers the handlers share.

/** The body as bytes, or null once it passes `limit` bytes, read no further than that. */
export async function boundedBytes(request: Request | Response, limit: number): Promise<Buffer | null> {
	if (Number(request.headers.get("Content-Length") ?? 0) > limit) return null;
	if (request.body === null) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of request.body) {
		size += chunk.byteLength;
		if (size > limit) return null;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** Decode a bounded body as UTF-8. */
export async function bounded(request: Request | Response, limit: number): Promise<string | null> {
	return (await boundedBytes(request, limit))?.toString("utf8") ?? null;
}

/** A plain-text response. */
export const text = (status: number, body: string, headers: Record<string, string> = {}): Response =>
	new Response(`${body}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

/** A JSON response. */
export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
