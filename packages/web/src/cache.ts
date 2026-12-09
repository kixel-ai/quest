import { bounded, WHOLE } from "./bounded";
import * as spend from "./spend";

// GET answers on an installation's token, kept in a Durable Object's storage so each is sent again with its ETag:
// GitHub answers an unchanged one `304 Not Modified`, which costs none of the installation's hourly limit, and the kept
// answer is served under the 304's own headers. Keyed by installation, not token: GitHub's ETags differ per token, so
// a new token's first read of each answer is paid and replaces the kept one, which is why tokens are minted only
// when the cached one nears expiry. Least recently used answers are dropped past a size, so what GitHub's answers can
// make this hold is bounded by design.

/** How much a cache keeps. */
export interface Limits {
	/** The most bytes of answers kept; past it the least recently used are dropped down to three quarters of it. */
	size: number;
	/** The largest answer kept, compressed. A larger one is still answered, just never revalidated. */
	entry: number;
	/** The most bytes of an answer read whole to keep; a longer one streams through to its reader, never kept. */
	whole: number;
}

/** 64 MiB in all, and answers well under a stored row's 2 MB. */
const LIMITS: Limits = { size: 64 * 1024 * 1024, entry: 1536 * 1024, whole: WHOLE };

/** Headers that describe the bytes as they came over the wire, not the body kept, which `fetch` has already decoded. */
const WIRE = ["content-encoding", "content-length", "transfer-encoding"];

/** The GET answers one Durable Object keeps to revalidate by ETag. */
export class Cache {
	readonly #sql: SqlStorage;
	/** A clock that never repeats, so the order answers were last used in is total. */
	#used: number;
	/** The bytes of every answer kept. */
	#total: number;

	constructor(
		sql: SqlStorage,
		readonly limits = LIMITS,
	) {
		this.#sql = sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS cache (
			key TEXT PRIMARY KEY, etag TEXT NOT NULL, headers TEXT NOT NULL, body BLOB NOT NULL, size INTEGER NOT NULL,
			used INTEGER NOT NULL)`);
		sql.exec("CREATE INDEX IF NOT EXISTS cache_used ON cache (used)");
		const { used, total } = sql
			.exec<{ used: number; total: number }>(
				"SELECT coalesce(max(used), 0) AS used, coalesce(sum(size), 0) AS total FROM cache",
			)
			.one();
		this.#used = used;
		this.#total = total;
	}

	/**
	 * `spend.send` for a request on `installation`'s token, sending a GET with the ETag of the answer kept for it and
	 * serving that answer on a 304. Any other method is sent as it is.
	 */
	async fetch(installation: number, input: RequestInfo | URL, init?: RequestInit, mode?: "index"): Promise<Response> {
		const request = new Request(input, init);
		if (request.method !== "GET") return spend.send(installation, input, init);
		// Its own would be either overridden by the kept answer's or answered with a 304 no one could serve.
		if (request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since"))
			throw new Error("a GET through the cache names its own validator");
		const url = new URL(request.url);
		const object = mode === "index" ? gitObjectId(url) : undefined;
		const key = JSON.stringify([installation, request.headers.get("Accept"), request.url, ...(object ? [object] : [])]);
		const kept = this.#sql
			.exec<{ etag: string; headers: string; body: ArrayBuffer; size: number }>(
				"SELECT etag, headers, body, size FROM cache WHERE key = ?",
				key,
			)
			.toArray()[0];
		if (object && kept) {
			request.signal.throwIfAborted();
			this.#sql.exec("UPDATE cache SET used = ? WHERE key = ?", ++this.#used, key);
			const headers = new Headers(JSON.parse(kept.headers) as [string, string][]);
			for (const [name] of [...headers]) if (name.startsWith("x-ratelimit-")) headers.delete(name);
			return new Response(await inflate(kept.body), { headers });
		}
		const headers = new Headers(request.headers);
		if (kept) headers.set("If-None-Match", kept.etag);
		const res = await spend.send(installation, request.url, { ...init, headers, signal: request.signal });
		// GitHub answers 304 only to the validator sent, which only a kept answer gives; the answer read then is served
		// even if a sweep dropped its row meanwhile.
		if (res.status === 304 && kept) {
			this.#sql.exec("UPDATE cache SET used = ? WHERE key = ?", ++this.#used, key);
			const served = new Headers(JSON.parse(kept.headers) as [string, string][]);
			for (const [name, value] of unwired(res)) served.set(name, value);
			return new Response(await inflate(kept.body), { status: 200, statusText: "OK", headers: served });
		}
		// A new answer or one gone replaces the kept one; an error, such as a rate limit, says nothing about it.
		if ([200, 404, 410].includes(res.status)) this.#drop(key);
		const etag = res.headers.get("ETag");
		if (res.status !== 200 || (etag === null && object === undefined)) return res;
		const read = await bounded(res.body, this.limits.whole);
		if ("stream" in read)
			return new Response(read.stream, { status: res.status, statusText: res.statusText, headers: unwired(res) });
		const body = read.whole.buffer as ArrayBuffer;
		if (object ? isGitObject(body, object) : settled(res, url, body)) await this.#keep(key, etag ?? "", res, body);
		return new Response(body, { status: res.status, statusText: res.statusText, headers: unwired(res) });
	}

	/** Drops the answer kept for `key`, if any, and its bytes from the total. */
	#drop(key: string): void {
		for (const { size } of this.#sql.exec<{ size: number }>("DELETE FROM cache WHERE key = ? RETURNING size", key))
			this.#total -= size;
	}

	async #keep(key: string, etag: string, res: Response, answer: ArrayBuffer): Promise<void> {
		const body = await deflate(answer);
		if (body.byteLength > this.limits.entry) return;
		const headers = JSON.stringify(unwired(res));
		const size = body.byteLength + headers.length + key.length;
		// Another read of the same answer may have kept it while this one was compressed.
		this.#drop(key);
		this.#sql.exec(
			"INSERT INTO cache (key, etag, headers, body, size, used) VALUES (?, ?, ?, ?, ?, ?)",
			key,
			etag,
			headers,
			body,
			size,
			++this.#used,
		);
		this.#total += size;
		if (this.#total <= this.limits.size) return;
		// Down to three quarters, so a full cache is swept once every quarter of its size kept rather than on every answer.
		this.#sql.exec(
			`DELETE FROM cache WHERE used < (SELECT min(used) FROM (
				SELECT used, sum(size) OVER (ORDER BY used DESC) AS running FROM cache) WHERE running <= ?)`,
			(this.limits.size * 3) / 4,
		);
		this.#total = this.#sql.exec<{ total: number }>("SELECT coalesce(sum(size), 0) AS total FROM cache").one().total;
	}
}

/** The SHA in a Git database object URL, where a verified answer can be reused by the index with no revalidation. */
function gitObjectId(url: URL): string | undefined {
	if (url.origin !== "https://api.github.com") return undefined;
	const match = /^\/repos\/[^/]+\/[^/]+\/git\/(blobs|commits|trees)\/([0-9a-f]{40})$/.exec(url.pathname);
	if (url.search !== "" && !(match?.[1] === "trees" && url.search === "?recursive=1")) return undefined;
	return match?.[2];
}

/** GitHub can resolve a ref in a tree URL, so keep only a complete answer to the object SHA itself. */
function isGitObject(body: ArrayBuffer, sha: string): boolean {
	try {
		const value = JSON.parse(new TextDecoder().decode(body)) as { sha?: string; truncated?: boolean } | null;
		return value?.sha === sha && value.truncated !== true;
	} catch {
		return false;
	}
}

/** `body` gzipped, as JSON shrinks several times over, so a large list still fits a row. */
function deflate(body: ArrayBuffer): Promise<ArrayBuffer> {
	return new Response(new Response(body).body?.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

/** A body {@link deflate} kept. */
function inflate(body: ArrayBuffer): Promise<ArrayBuffer> {
	return new Response(new Response(body).body?.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

/** A response's headers but those describing its bytes on the wire. */
function unwired(res: Response): [string, string][] {
	return [...res.headers].filter(([name]) => !WIRE.includes(name));
}

/**
 * Whether a 304 can show that an answer is still whole: a 304 carries no `Link`, and its ETag covers only the body, so
 * a full last page of a bare list, whose next page may since have appeared without changing it, is read whole each
 * time; a page not full changes when anything joins it. A list wrapped in an object, as check runs are, carries its
 * `total_count`, which changes when anything joins any page.
 */
function settled(res: Response, url: URL, body: ArrayBuffer): boolean {
	if (/rel="next"/.test(res.headers.get("Link") ?? "")) return true;
	let rows: unknown;
	try {
		rows = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return true;
	}
	return !Array.isArray(rows) || rows.length < Number(url.searchParams.get("per_page") ?? 30);
}
