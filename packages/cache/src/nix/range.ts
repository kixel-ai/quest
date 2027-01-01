// HTTP byte ranges (RFC 9110): what a request asks of an object, and the partial answers.

/** An inclusive byte range of an object. */
export interface Span {
	start: number;
	end: number;
}

/**
 * The single byte range a `GET` asks of an object with `etag` and `size` (RFC 9110), or null for the whole object: for
 * no Range, a malformed or multi-range one, or an If-Range naming another version.
 */
export function range(request: Request, etag: string, size: number): Span | "unsatisfiable" | null {
	const header = request.headers.get("Range");
	if (request.method !== "GET" || header === null) return null;
	// A date or weak validator never matches: the cache sends no Last-Modified, and If-Range compares strongly.
	const ifRange = request.headers.get("If-Range");
	if (ifRange !== null && (ifRange !== etag || etag.startsWith("W/"))) return null;
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (match === null) return null;
	const [, first = "", last = ""] = match;
	if (first === "") {
		if (last === "") return null;
		const suffix = Number(last);
		if (suffix === 0 || size === 0) return "unsatisfiable";
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(first);
	const end = last === "" ? Number.POSITIVE_INFINITY : Number(last);
	if (end < start) return null;
	if (start >= size) return "unsatisfiable";
	return { start, end: Math.min(end, size - 1) };
}

/** A `206` of `body`, the `span` of an object of `size` bytes, with the whole object's other `headers`. */
export function partial(body: ReadableStream<Uint8Array>, headers: HeadersInit, span: Span, size: number): Response {
	const sliced = new Headers(headers);
	sliced.set("Content-Range", `bytes ${span.start}-${span.end}/${size}`);
	sliced.set("Content-Length", String(span.end - span.start + 1));
	return new Response(body, { status: 206, headers: sliced });
}

/** A `416` for a range past the end of an object of `size` bytes. */
export function unsatisfiable(headers: HeadersInit, size: number): Response {
	const refused = new Headers(headers);
	refused.delete("Content-Length");
	refused.set("Content-Range", `bytes */${size}`);
	refused.set("Cache-Control", "no-store");
	return new Response(null, { status: 416, headers: refused });
}
