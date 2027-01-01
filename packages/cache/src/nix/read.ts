import type { AwsClient } from "aws4fetch";
import { NAR, NARINFO } from "../narinfo";
import { resend } from "../r2";
import { logError } from "../response";
import { answer, discard } from "../s3";
import { type Bucket, objectUrl, type PublicBuckets } from "./bucket";
import { partial, range, unsatisfiable } from "./range";
import { resume } from "./stream";

/** Admission to the private buckets, and reporting, supplied by the Worker that serves the cache. */
export interface ReadAccess {
	read(authorization: string | undefined, now: number): Promise<Bucket[] | Response>;
	lost(error: unknown): void;
}

/** The host the cache answers on. */
export const HOST = "nix.kixel.quest";

// Priority 41 puts the public cache right after cache.nixos.org (40), so Nix asks here only for what nixpkgs lacks,
// and the private one after it, since it answers the public paths too.
const cacheInfo = (priority: number) => `StoreDir: /nix/store\nWantMassQuery: 1\nPriority: ${priority}\n`;

/** Usage instructions served at the cache root. */
const USAGE = `Kixel Quest's Nix binary cache.

extra-substituters = https://${HOST}
extra-trusted-public-keys = nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=
`;

/** Answers a `GET` or `HEAD` of `path`; `ctx` fills the edge cache once a public read is answered. */
export async function read(
	request: Request,
	path: string,
	publicBuckets: PublicBuckets,
	ctx: ExecutionContext,
	access: ReadAccess,
	now: number,
): Promise<Response> {
	const isPrivate = path === "/private" || path.startsWith("/private/");
	let sources: readonly Bucket[] = publicBuckets;
	if (isPrivate) {
		const privateBuckets = await access.read(request.headers.get("Authorization") ?? undefined, now);
		if (privateBuckets instanceof Response) return privateBuckets;
		sources = [...privateBuckets, ...publicBuckets];
	}
	const key = (isPrivate ? path.slice("/private".length) : path).replace(/^\//, "");
	const cacheControl = (immutable: boolean, maxAge: number) =>
		isPrivate ? "private, no-store" : immutable ? "public, max-age=31536000, immutable" : `public, max-age=${maxAge}`;

	if (key === "") {
		return new Response(USAGE, {
			headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": cacheControl(false, 3600) },
		});
	}
	if (key === "nix-cache-info") {
		return new Response(request.method === "HEAD" ? null : cacheInfo(isPrivate ? 42 : 41), {
			headers: { "Content-Type": "text/x-nix-cache-info", "Cache-Control": cacheControl(false, 3600) },
		});
	}
	// Only the two shapes Nix reads, so a key never needs escaping and nothing else in a bucket is reachable.
	const nar = NAR.test(key);
	if (!nar && !NARINFO.test(key)) {
		return new Response("Not Found", { status: 404, headers: { "Cache-Control": cacheControl(false, 300) } });
	}

	// Public objects are kept in the data center's cache under their public URL, so a closure many hosts substitute is
	// read from R2 once per data center. The private cache never reads or writes it: nothing it serves may reach a
	// caller another admission did not pass.
	const edge = isPrivate ? null : new Request(`https://${HOST}/${key}`);
	if (edge !== null) {
		const hit = await caches.default.match(edge);
		if (hit !== undefined) {
			const answered = await served(request, edge, hit);
			if (answered !== null) return answered;
		}
	}

	let failed = false;
	for (const source of sources) {
		const r2 = source.reader;
		const url = objectUrl(source, key);
		let response: Response;
		try {
			// Only the first read resends R2's brief refusals, which would otherwise answer Nix a 503 that soon disables the cache:
			// an edge fill has no one waiting, and a broken body has its own resumes.
			response = await resend(request.method, url, () => r2.fetch(url, { method: request.method }));
		} catch (error) {
			logError(`Nix cache read unavailable: ${source.name}/${key}`, error);
			failed = true;
			continue;
		}
		// A rejected signature or key is a deploy error.
		if (response.status === 401 || response.status === 403) {
			await discard(response);
			throw new Error(`${source.name} rejected the read of ${key}: ${response.status}`);
		}
		if (response.status !== 200) {
			// Another bucket may still serve the path; an unavailable one is remembered for the answer if none does.
			if (response.status === 429 || response.status >= 500) {
				// Logged after the answer, so a slow error body never holds up the next bucket.
				const unavailable = `Nix cache read unavailable: ${source.name}/${key}`;
				ctx.waitUntil(answer(response).then((status) => console.error(`${unavailable} answered ${status}`)));
				failed = true;
			} else {
				await discard(response);
			}
			continue;
		}

		const size = Number(response.headers.get("Content-Length") ?? Number.NaN);
		const etag = response.headers.get("ETag");
		if (!Number.isSafeInteger(size) || !etag) {
			await discard(response);
			throw new Error(`${source.name}/${key} answered without a usable length and etag`);
		}
		const headers = {
			"Content-Type": nar ? "application/x-nix-nar" : "text/x-nix-narinfo",
			"Cache-Control": cacheControl(nar, 300),
			"Content-Length": String(size),
			"Accept-Ranges": "bytes",
			ETag: etag,
		};
		if (request.method === "HEAD" || !response.body) {
			await discard(response);
			return new Response(null, { headers });
		}
		const span = range(request, etag, size);
		if (span === "unsatisfiable") {
			await discard(response);
			return unsatisfiable(headers, size);
		}
		// The edge keeps the whole object even when a range was asked, never a 206.
		if (edge !== null && size <= EDGE_LIMIT) ctx.waitUntil(keep(r2, url, edge, etag, headers));
		// A range is read anew from its first byte rather than read through up to it.
		if (span !== null) await discard(response);
		const { start, end } = span ?? { start: 0, end: size - 1 };
		// A plain stream drops Content-Length, and with it Nix's check for a short body. The fixed-length stream keeps
		// it, and errors, rather than ends, if the resumed bytes don't add up. A failed pipe already errored `readable`.
		const { readable, writable } = new FixedLengthStream(end - start + 1);
		const body = span === null ? response.body : null;
		resume(r2, url, key, { body, start, end, etag, lost: access.lost })
			.pipeTo(writable)
			.catch(() => {});
		return span === null ? new Response(readable, { headers }) : partial(readable, headers, span, size);
	}

	// A miss only once every bucket answered: Nix keeps a 404 for an hour whatever the headers say, so a bucket that
	// refused every resend, which may hold the path, is a 503, which Nix retries and then skips the cache for briefly.
	if (failed) {
		// Nix falls back to building, so report the outage here.
		access.lost(new Error(`no bucket that may hold ${key} could be read`));
		return new Response("Storage is unavailable.\n", {
			status: 503,
			headers: { "Cache-Control": "no-store", "Retry-After": "5" },
		});
	}
	return new Response("Not Found", { status: 404, headers: { "Cache-Control": cacheControl(false, 60) } });
}

/**
 * Answers `request` from the edge's `hit`, or null to read R2 instead: for an entry kept before entries carried an
 * ETag, which ranges need, or when the Cache API does not answer the exact slice asked.
 */
async function served(request: Request, edge: Request, hit: Response): Promise<Response | null> {
	const etag = hit.headers.get("ETag");
	const size = Number(hit.headers.get("Content-Length") ?? Number.NaN);
	if (etag === null || !Number.isSafeInteger(size)) {
		await discard(hit);
		return null;
	}
	const headers = new Headers(hit.headers);
	if (request.method === "HEAD") {
		await discard(hit);
		return new Response(null, { headers });
	}
	const span = range(request, etag, size);
	if (span === null) return new Response(hit.body, { headers });
	await discard(hit);
	if (span === "unsatisfiable") return unsatisfiable(headers, size);
	// The Cache API slices a kept answer that has a Content-Length; only the exact slice of the same object is sent.
	const slice = await caches.default.match(
		new Request(edge.url, { headers: { Range: `bytes=${span.start}-${span.end}` } }),
	);
	if (slice === undefined) return null;
	if (
		slice.status !== 206 ||
		!slice.body ||
		slice.headers.get("ETag") !== etag ||
		slice.headers.get("Content-Range") !== `bytes ${span.start}-${span.end}/${size}`
	) {
		await discard(slice);
		return null;
	}
	return partial(slice.body, headers, span, size);
}

/** The largest object the Cache API keeps; a larger NAR is read from R2 every time. */
const EDGE_LIMIT = 512 * 1000 * 1000;

/**
 * Keeps the public object at `url` in the data center's cache under `edge`, with the headers its answer sent. It reads
 * the object again rather than tee the answer, which would hold whatever the slower of Nix and the cache has not read
 * yet, up to a whole NAR, in the isolate's memory. Only the object answered, with `etag`, is kept.
 */
async function keep(r2: AwsClient, url: string, edge: Request, etag: string, headers: HeadersInit): Promise<void> {
	try {
		// Compared rather than sent as If-Match: aws4fetch signs every conditional header, and Cloudflare may drop one
		// from a subrequest, which R2 then refuses as a bad signature.
		const response = await r2.fetch(url);
		if (response.status !== 200 || !response.body || response.headers.get("ETag") !== etag) {
			await discard(response);
			throw new Error(`R2 answered ${response.status}, etag ${response.headers.get("ETag")} for ${etag}`);
		}
		await caches.default.put(edge, new Response(response.body, { headers }));
	} catch (error) {
		// Nothing waits on it: the read was answered, and the next one reads R2 again.
		logError(`Nix cache edge fill failed: ${edge.url}`, error);
	}
}
