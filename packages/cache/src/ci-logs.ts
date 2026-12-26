import { access, type Verify } from "@kixel-ai/quest-protocol/access";
import {
	CI_LOG_ID,
	CI_LOG_INFLATED_LIMIT,
	CI_LOG_MAX_AGE,
	CI_LOG_PATH,
	CI_LOG_RECORD_LIMIT,
	CI_LOG_UPLOAD_LIMIT,
	type CiLogHeader,
	type CiLogTask,
	cleanTask,
	parseCiHeader,
} from "@kixel-ai/quest-protocol/ci-logs";
import { boundedBytes } from "@kixel-ai/quest-protocol/http";
import { redactCiText } from "@kixel-ai/quest-protocol/redact";
import { allowedOwner, orgsFor, validToken } from "./auth";
import { viewer } from "./ci-viewer";
import { json } from "./response";

class TooLarge extends Error {}

// Do not buffer an inflated run or a whole HTML page. Limit even a highly compressible
// upload to one Worker memory budget of decoded data, processed a record at a time.
async function* lines(body: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	let pending = "";
	let total = 0;
	for await (const bytes of body.pipeThrough(new DecompressionStream("gzip"))) {
		total += bytes.length;
		if (total > CI_LOG_INFLATED_LIMIT) throw new TooLarge();
		const block = pending + decoder.decode(bytes, { stream: true });
		let start = 0;
		for (let end = block.indexOf("\n"); end >= 0; end = block.indexOf("\n", start)) {
			if (end - start > CI_LOG_RECORD_LIMIT) throw new TooLarge();
			yield JSON.parse(block.slice(start, end)) as unknown;
			start = end + 1;
		}
		pending = block.slice(start);
		if (pending.length > CI_LOG_RECORD_LIMIT) throw new TooLarge();
	}
	if (pending + decoder.decode() !== "") throw new Error("Incomplete log record");
}

async function* tasks(records: AsyncGenerator<unknown>): AsyncGenerator<CiLogTask | string> {
	let started = false;
	for await (const record of records) {
		if (typeof record === "string") {
			if (!started) throw new Error("Output before task");
			yield record;
		} else {
			started = true;
			yield cleanTask(record);
		}
	}
	if (!started) throw new Error("No CI tasks");
}

function stream(parts: AsyncGenerator<string>) {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const part = await parts.next();
			if (part.done) controller.close();
			else controller.enqueue(encoder.encode(part.value));
		},
		async cancel() {
			await parts.return(undefined);
		},
	});
}

/** The sanitized log, gzipped, or null once it passes `limit` bytes. */
export async function compress(header: CiLogHeader, records: AsyncGenerator<unknown>, limit: number) {
	const gzip = new CompressionStream("gzip");
	const writer = gzip.writable.getWriter();
	const encoder = new TextEncoder();
	async function write() {
		try {
			await writer.write(encoder.encode(`${JSON.stringify(header)}\n`));
			for await (const row of tasks(records)) {
				const clean = typeof row === "string" ? redactCiText(row, true) : row;
				await writer.write(encoder.encode(`${JSON.stringify(clean)}\n`));
			}
			await writer.close();
		} catch (error) {
			// Keep the original validation error on this side of workerd's native gzip stream.
			void writer.abort(error).catch(() => {});
			throw error;
		}
	}
	const [written, body] = await Promise.allSettled([write(), boundedBytes(new Response(gzip.readable), limit)]);
	// Passing the limit cancels the readable, which fails the write too: report the size, not that failure.
	if (body.status === "fulfilled" && body.value === null) return null;
	if (written.status === "rejected") throw written.reason;
	if (body.status === "rejected") throw body.reason;
	return body.value;
}

async function upload(request: Request, env: Env, id: string, bucket: R2Bucket, token?: string) {
	if (!token || !(await validToken(token, env.CI_LOGS_WRITER_TOKEN_SHA256, "CI_LOGS_WRITER_TOKEN_SHA256")))
		return json({ error: "Scheduler token required" }, 401);
	const bytes = await boundedBytes(request, CI_LOG_UPLOAD_LIMIT);
	const tooLarge = () => json({ error: "CI log too large" }, 413);
	if (bytes === null) return tooLarge();
	let header: CiLogHeader;
	let stored: Uint8Array | null;
	try {
		const records = lines(new Response(bytes).body!);
		header = parseCiHeader((await records.next()).value);
		if (!allowedOwner(env, header.repository) || id.startsWith("pub_") !== (header.visibility === "public")) {
			await records.return(undefined);
			return json({ error: "Invalid repository or visibility" }, 400);
		}
		// Re-encode only validated, sanitized fields. Never store the caller's gzip metadata.
		stored = await compress(header, records, CI_LOG_UPLOAD_LIMIT);
	} catch (err) {
		return err instanceof TooLarge ? tooLarge() : json({ error: "Expected a gzipped CI log" }, 400);
	}
	if (stored === null) return tooLarge();
	const result = await bucket.put(id, stored, {
		onlyIf: { etagDoesNotMatch: "*" },
		httpMetadata: {
			contentType: "application/gzip",
			cacheControl: header.visibility === "public" ? "public, immutable" : "private, no-store",
		},
		customMetadata: { repository: header.repository },
	});
	return result ? json({ id }, 201) : json({ error: "Log already completed" }, 409);
}

let verifier: { team: string; audience: string; verify: Verify } | undefined;

async function privateReader(env: Env, request: Request, token?: string) {
	if (token) return orgsFor(env, token);
	const { CF_ACCESS_TEAM: team, CF_ACCESS_AUD: audience } = env;
	if (verifier?.team !== team || verifier.audience !== audience)
		verifier = { team, audience, verify: access(team, audience) };
	return (await verifier.verify(request)) ? "maintainer" : new Set<string>();
}

export async function ciLogs(request: Request, env: Env, pathname: string) {
	const id = pathname.slice(CI_LOG_PATH.length);
	const missing = () => json({ error: "Not Found" }, 404);
	if (id.length > 1024 || !CI_LOG_ID.test(id)) return missing();
	const isPublic = id.startsWith("pub_");
	const bucket = isPublic ? env.CI_LOGS_PUBLIC : env.CI_LOGS_PRIVATE;
	const token = /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
	if (request.method === "PUT") return upload(request, env, id, bucket, token);
	if (request.method !== "GET") return json({ error: "Expected PUT or GET" }, 405, { Allow: "PUT, GET" });
	const reader = isPublic ? "public" : await privateReader(env, request, token);
	if (typeof reader !== "string" && !reader.size) return json({ error: "Authentication required" }, 401);
	const object = await bucket.get(id);
	const repository = object?.customMetadata?.repository;
	const remaining = object ? CI_LOG_MAX_AGE - Math.ceil((Date.now() - object.uploaded.getTime()) / 1000) : 0;
	// A scoped token gets exactly the same refusal for absent, expired and other owners' IDs.
	if (
		typeof reader !== "string" &&
		(!repository || remaining <= 0 || !reader.has(allowedOwner(env, repository) ?? ""))
	) {
		await object?.body.cancel();
		return json({ error: "Forbidden" }, 403);
	}
	if (!object || remaining <= 0) {
		await object?.body.cancel();
		return missing();
	}
	const records = lines(object.body);
	const header = parseCiHeader((await records.next()).value);
	if (header.repository !== repository || (header.visibility === "public") !== isPublic) {
		await records.return(undefined);
		throw new Error("Mismatched CI object metadata");
	}
	const raw = new URL(request.url).searchParams.get("raw") === "1" || request.headers.get("Accept") === "text/plain";
	return new Response(stream(viewer(header, tasks(records), raw)), {
		headers: {
			"Content-Type": raw ? "text/plain; charset=utf-8" : "text/html; charset=utf-8",
			"Cache-Control": isPublic ? `public, max-age=${remaining}, immutable` : "private, no-store",
			Vary: "Accept",
			"Content-Security-Policy":
				"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
		},
	});
}
