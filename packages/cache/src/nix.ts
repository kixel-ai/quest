// The shared Nix binary cache at nix.kixel.quest, served from private Cloudflare R2 buckets:
//
//   nix-public-release   public release closures, kept forever
//   nix-public-ci        public CI closures, which a lifecycle rule expires 30 days after their last upload
//   nix-private-<owner>  an account's private repositories' closures, kept forever
//
//   /nix-cache-info               the public cache: both public buckets, for anyone
//   /<hash>.narinfo               signed path metadata, pointing into nar/
//   /nar/<filehash>.nar.<ext>     a compressed archive, named by its own hash
//   /private/...                  the reader's authorized private buckets, then the public buckets
//
// Each data center keeps the public narinfos and NARs it served in its Cache API, for as long as their Cache-Control
// says; it never keeps a private answer, nor a 206 answering a single byte Range, which is sliced from the whole copy.
//
// CI writes with its GitHub Actions OIDC token instead of a stored key (src/oidc.ts): `POST /push/upload` presigns a
// R2 `PUT` for each NAR, bound to the hash its key names, which the job uploads directly, since a Worker request body caps at 100 MB, then
// `POST /push/narinfo` has the Worker sign each path's metadata with the cache's key and store it, so no job ever
// holds an R2 write key or a signing key. `POST /push/missing` first names the paths a push must upload, so an unchanged
// closure uploads nothing. `POST /push/refresh` keeps the paths a public build reused in nix-public-ci by
// copying a path's NAR and narinfo onto themselves once either was uploaded over a week ago, which R2 stores as new
// uploads. Public tags write the release bucket, public branches write the CI bucket,
// and private or internal repositories write their owner's bucket.

import type { AwsClient } from "aws4fetch";
import { NAR, NARINFO, type NarInfo, narChecksum, parseNarInfo, signNarInfo, storedSignatures } from "./narinfo";
import * as oidc from "./oidc";
import { client, endpoint, resend, retrying } from "./r2";
import { json, logError } from "./response";
import { amzDate, answer, discard, each, errorCode } from "./s3";

type BucketKeys<Prefix extends string> = Record<
	"NIX_R2_ENDPOINT" | `${Prefix}_${"READ" | "WRITE"}_KEY${"" | "_ID"}`,
	string
>;
type Env = BucketKeys<"NIX_R2_PUBLIC_RELEASE" | "NIX_R2_PUBLIC_CI"> & { NIX_SIGNING_KEY_PUBLIC: string };

/** Admission and reporting are supplied by the Worker that serves the cache. */
interface Access {
	read(authorization: string | undefined, now: number): Promise<Bucket[] | Response>;
	push(claims: oidc.Claims): Promise<{ privateBucket?: Bucket; tagGuarded(): Promise<boolean> } | Response>;
	lost(error: unknown): void;
}

/** The host the cache answers on. */
export const HOST = "nix.kixel.quest";

type Cache = "public-release" | "public-ci" | "private";

/** A storage destination with bucket-scoped credentials and its Nix signing key. */
export interface Bucket {
	kind: Cache;
	endpoint: string;
	name: string;
	reader: AwsClient;
	writer: AwsClient;
	signingKey: string;
}

type PublicBuckets = readonly [release: Bucket, ci: Bucket];

// Priority 41 puts the public cache right after cache.nixos.org (40), so Nix asks here only for what nixpkgs lacks,
// and the private one after it, since it answers the public paths too.
const cacheInfo = (priority: number) => `StoreDir: /nix/store\nWantMassQuery: 1\nPriority: ${priority}\n`;

/** Usage instructions served at the cache root. */
const USAGE = `Kixel Quest's Nix binary cache.

extra-substituters = https://${HOST}
extra-trusted-public-keys = nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=
`;

/** How long a presigned upload stays valid: long enough to start a large closure's NARs one after another. */
const UPLOAD_AGE = 60 * 60;

/** The largest push request: a list of keys or narinfos, never a NAR, which goes straight to R2. */
const PUSH_LIMIT = 1024 * 1024;

/** The most store path hashes one refresh or missing query names. */
const HASH_LIMIT = 1000;

const PUBLISHER = ".github/workflows/nix-cache.yml";

/**
 * Quest's shared publisher, which a repository's own PUBLISHER may call, at a commit, a `v*` release tag, or `main`.
 * Another branch is any writer's to push. Only the owner and repository names are case-insensitive.
 */
const SHARED_REPOSITORY = "kixel-ai/quest";
const SHARED_PUBLISHER =
	/^\/\.github\/workflows\/nix-cache-publish\.yml@(?:[0-9a-f]{40}|refs\/tags\/v[^/]+|refs\/heads\/main)$/;

/** Events that may write. `pull_request_target` and `workflow_run` can act on a PR. */
const EVENTS = new Set(["push", "schedule", "workflow_dispatch", "release"]);

/** Resolves a Nix bucket from its deployment's Wrangler secret bindings. */
export function bucket<Prefix extends string>(
	env: BucketKeys<Prefix>,
	prefix: Prefix,
	kind: Cache,
	name: string,
	signingKey: string,
): Bucket {
	return {
		kind,
		name,
		endpoint: endpoint(env.NIX_R2_ENDPOINT),
		reader: client(env[`${prefix}_READ_KEY_ID`], env[`${prefix}_READ_KEY`]),
		writer: client(env[`${prefix}_WRITE_KEY_ID`], env[`${prefix}_WRITE_KEY`]),
		signingKey,
	};
}

const objectUrl = (bucket: Bucket, key: string) => `${bucket.endpoint}/${bucket.name}/${key}`;

/** Answers a request to {@link HOST}; `ctx` fills the edge cache once a public read is answered. */
export async function serve(request: Request, env: Env, ctx: ExecutionContext, access: Access): Promise<Response> {
	const now = Date.now();
	const path = new URL(request.url).pathname;
	// Releases take priority because they never expire.
	const publicBuckets: PublicBuckets = [
		bucket(env, "NIX_R2_PUBLIC_RELEASE", "public-release", "nix-public-release", env.NIX_SIGNING_KEY_PUBLIC),
		bucket(env, "NIX_R2_PUBLIC_CI", "public-ci", "nix-public-ci", env.NIX_SIGNING_KEY_PUBLIC),
	];
	if (request.method === "POST") {
		if (path === "/push/upload") return push(request, publicBuckets, access, now, upload);
		if (path === "/push/narinfo") return push(request, publicBuckets, access, now, narinfo);
		if (path === "/push/refresh") return push(request, publicBuckets, access, now, refresh);
		if (path === "/push/missing") return push(request, publicBuckets, access, now, missing);
		return json({ error: "Not a push endpoint." }, 404);
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
	}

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
		// The edge keeps the whole object even when a range was asked, never a 206.
		if (edge !== null && size <= EDGE_LIMIT) ctx.waitUntil(keep(r2, url, edge, etag, headers));
		const span = range(request, etag, size);
		if (span === "unsatisfiable") {
			await discard(response);
			return unsatisfiable(headers, size);
		}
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

/** An inclusive byte range of an object. */
interface Span {
	start: number;
	end: number;
}

/**
 * The single byte range a `GET` asks of an object with `etag` and `size` (RFC 9110), or null for the whole object: for
 * no Range, a malformed or multi-range one, or an If-Range naming another version.
 */
function range(request: Request, etag: string, size: number): Span | "unsatisfiable" | null {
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
function partial(body: ReadableStream<Uint8Array>, headers: HeadersInit, span: Span, size: number): Response {
	const sliced = new Headers(headers);
	sliced.set("Content-Range", `bytes ${span.start}-${span.end}/${size}`);
	sliced.set("Content-Length", String(span.end - span.start + 1));
	return new Response(body, { status: 206, headers: sliced });
}

/** A `416` for a range past the end of an object of `size` bytes. */
function unsatisfiable(headers: HeadersInit, size: number): Response {
	const refused = new Headers(headers);
	refused.delete("Content-Length");
	refused.set("Content-Range", `bytes */${size}`);
	refused.set("Cache-Control", "no-store");
	return new Response(null, { status: 416, headers: refused });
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

/**
 * How many times one response resumes a body R2 fails to finish. The response already sent its status and length, so
 * the only other outcome is a reset connection, which Nix answers by disabling the whole cache for a minute.
 */
const RESUMES = 5;

/**
 * Bytes `start` through `end` of the object at `url` with `etag`: `body` if given, which starts at `start`, else a
 * ranged read, resumed from where it broke with another ranged read, up to {@link RESUMES} times.
 */
function resume(
	r2: AwsClient,
	url: string,
	key: string,
	from: {
		body: ReadableStream<Uint8Array> | null;
		start: number;
		end: number;
		etag: string;
		lost: (error: unknown) => void;
	},
): ReadableStream<Uint8Array> {
	let reader = from.body?.getReader();
	const length = from.end - from.start + 1;
	let sent = 0;
	// The first ranged read, when no body was given, is no resume.
	let resumes = from.body === null ? -1 : 0;
	let cancelled = false;
	let failure: unknown;

	return new ReadableStream({
		async pull(controller) {
			for (;;) {
				if (reader !== undefined) {
					let chunk: ReadableStreamReadResult<Uint8Array> | undefined;
					try {
						chunk = await reader.read();
					} catch (error) {
						if (cancelled) return;
						// Every byte already arrived; only the end of the stream was lost.
						if (sent === length) return controller.close();
						logError(`Nix cache body read failed at byte ${from.start + sent}, resuming: ${key}`, error);
						failure = error;
						reader = undefined;
					}
					// A read the client's cancel ended is no failure to resume, and its stream is already closed.
					if (cancelled) return;
					if (chunk?.done) return controller.close();
					if (chunk) {
						sent += chunk.value.byteLength;
						return controller.enqueue(chunk.value);
					}
				}
				const at = from.start + sent;
				if (resumes++ >= RESUMES) {
					logError(`Nix cache body failed at byte ${at}, out of resumes: ${key}`, failure);
					from.lost(failure);
					return controller.error(failure);
				}
				// Only the same object continues the stream: another etag ends the stream instead of splicing another
				// object's bytes. It is compared rather than sent as If-Match, which aws4fetch would sign and Cloudflare may
				// drop from a subrequest (Range it leaves unsigned).
				try {
					const next = await r2.fetch(url, { headers: { Range: `bytes=${at}-${from.end}` } });
					// The ETag first, so a replaced object of another size ends the stream rather than spending resumes.
					if (next.status === 206 && next.headers.get("ETag") !== from.etag) {
						await discard(next);
						return controller.error(new Error(`object changed mid-read: ${key}`));
					}
					const answered = next.headers.get("Content-Range");
					if (next.status !== 206 || !next.body || !answered?.startsWith(`bytes ${at}-${from.end}/`)) {
						await discard(next);
						throw new Error(`ranged read answered ${next.status} (${answered})`);
					}
					if (cancelled) return next.body.cancel();
					reader = next.body.getReader();
				} catch (error) {
					logError(`Nix cache ranged read failed at byte ${at}: ${key}`, error);
					failure = error;
				}
			}
		},
		cancel(reason) {
			cancelled = true;
			return reader?.cancel(reason);
		},
	});
}

/** What follows `repository`, named in any case, in a workflow ref, or undefined when it names another repository. */
function within(workflow: string | undefined, repository: string): string | undefined {
	if (workflow?.slice(0, repository.length).toLowerCase() !== repository.toLowerCase()) return undefined;
	return workflow.slice(repository.length);
}

/** A verified push: the job's repository, its write destination, and the public buckets to check for existing paths. */
interface Pusher {
	repository: string;
	publicBuckets: PublicBuckets;
	target: Bucket;
}

/**
 * Verifies the push's OIDC token and passes its JSON body and bucket selection to `handle`.
 */
async function push(
	request: Request,
	publicBuckets: PublicBuckets,
	access: Access,
	now: number,
	handle: (pusher: Pusher, body: Record<string, unknown>, now: number) => Promise<Response>,
): Promise<Response> {
	const claims = await oidc.verify(request.headers.get("Authorization") ?? undefined);
	if (claims instanceof Response) return claims;
	// The run must start in the repository's own publisher, and its job be defined there or in Quest's shared one.
	const own = (workflow: string | undefined) => within(workflow, claims.repository) === `/${PUBLISHER}@${claims.ref}`;
	const shared = SHARED_PUBLISHER.test(within(claims.jobWorkflowRef, SHARED_REPOSITORY) ?? "");
	if (!own(claims.workflowRef) || !(own(claims.jobWorkflowRef) || shared)) {
		return json(
			{
				error:
					`Only ${claims.repository}/${PUBLISHER} at ${claims.ref} may push to the Nix cache, directly or by calling ` +
					`${SHARED_REPOSITORY}'s nix-cache-publish.yml at a full commit SHA, a v* tag, or main.`,
			},
			403,
		);
	}
	// A protection rule on the ref means only reviewed code, or an admin, put the run there: an unprotected tag is any
	// writer's to push. A `v*` tag is a release tag the organizations' shared ruleset lets only admins create or move
	// (the repository's managed ruleset). The ruleset's `v*` matches no `/`, so neither does this.
	const release = /^refs\/tags\/v[^/]*$/.test(claims.ref);
	const tag = claims.ref.startsWith("refs/tags/");
	// Until private repositories rename the `release` branch they deploy from to `stable`: their hosts accept only paths
	// this cache signed. A public one publishes releases from its tags.
	const deployed = claims.ref === "refs/heads/release" && claims.visibility !== "public";
	const ref = claims.ref === "refs/heads/main" || claims.ref === "refs/heads/stable" || deployed || tag;
	if (!ref || !claims.protected || !EVENTS.has(claims.event)) {
		return json(
			{
				error: `Only a protected main, stable, private release, or tag run started by ${[...EVENTS].join(", ")} pushes to the Nix cache.`,
			},
			403,
		);
	}
	const allowed = await access.push(claims);
	if (allowed instanceof Response) return allowed;
	// A push fails whole on one failed R2 call, so it rides out R2's brief bursts of 5xx answers that reads fall back from.
	const retried = (bucket: Bucket): Bucket => ({
		...bucket,
		reader: retrying(bucket.reader),
		writer: retrying(bucket.writer),
	});
	const pushBuckets: PublicBuckets = [retried(publicBuckets[0]), retried(publicBuckets[1])];
	const target =
		claims.visibility === "public" ? pushBuckets[tag ? 0 : 1] : allowed.privateBucket && retried(allowed.privateBucket);
	if (target === undefined) return json({ error: "This GitHub owner has no private Nix bucket." }, 403);
	// Required, since the runtime holds a body to its Content-Length, while a streamed one could run to 100 MB.
	const declared = request.headers.get("Content-Length");
	const length = Number(declared);
	if (declared === null || !Number.isSafeInteger(length) || length > PUSH_LIMIT) {
		const status = declared === null ? 411 : 413;
		return json({ error: `A push takes a Content-Length of at most ${PUSH_LIMIT} bytes.` }, status);
	}
	if (tag && !release) {
		// `ref_protected` is also true for a tag a rule guards only against deletion, which any writer could create.
		let guarded: boolean;
		try {
			guarded = await allowed.tagGuarded();
		} catch (err) {
			logError(`Reading ${claims.repository}'s tag rulesets failed`, err);
			return json({ error: `Kixel Quest could not read ${claims.repository}'s tag rulesets; push again.` }, 503);
		}
		if (!guarded) {
			return json(
				{
					error:
						`${claims.ref} pushes to the Nix cache only once an active ruleset of ${claims.repository} restricts ` +
						"both creating and updating it, and lets only owners, the Admin and Maintain roles, and Apps other " +
						"than GitHub Actions bypass it (a ruleset whose bypass list the App cannot read, as an organization's, counts for none).",
				},
				403,
			);
		}
	}

	let body: unknown;
	try {
		body = JSON.parse(await request.text());
	} catch {
		return json({ error: "Not JSON." }, 400);
	}
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return json({ error: "Not a JSON object." }, 400);
	try {
		return await handle(
			{ repository: claims.repository, publicBuckets: pushBuckets, target },
			body as Record<string, unknown>,
			now,
		);
	} catch (err) {
		logError(`Nix cache push failed for ${claims.repository}`, err);
		return json({ error: "Storage failed partway; send the same request again." }, 500);
	}
}

/** The cache a push body names, once its job may write it, else the refusal. */
function target(pusher: Pusher, body: Record<string, unknown>): Bucket | Response {
	const cache = body.cache;
	if (cache !== "public-release" && cache !== "public-ci" && cache !== "private") {
		return json({ error: 'Expected "cache": "public-release", "public-ci", or "private".' }, 400);
	}
	if (cache !== pusher.target.kind) {
		return json({ error: `${pusher.repository} may push only to ${pusher.target.kind}.` }, 403);
	}
	return pusher.target;
}

/**
 * `{cache, nars: ["nar/<filehash>.nar.<ext>", ...]}`: a presigned `PUT`, valid {@link UPLOAD_AGE}, for each, bound to
 * the SHA-256 its key names and to no content encoding, so R2 refuses any other bytes and no URL can overwrite a stored
 * NAR with others.
 */
async function upload(pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
	const cache = target(pusher, body);
	if (cache instanceof Response) return cache;
	const nars = body.nars;
	if (!Array.isArray(nars) || !nars.every((nar) => typeof nar === "string" && NAR.test(nar))) {
		return json({ error: 'Expected "nars": a list of "nar/<filehash>.nar.<ext>" keys.' }, 400);
	}
	const r2 = cache.writer;
	const datetime = amzDate(now);
	const uploads: Record<string, { url: string; headers: Record<string, string> }> = {};
	for (const nar of new Set(nars as string[])) {
		// Signed too, so an upload can't store an encoding that R2 would then serve and the Worker's reads would decode.
		const headers = { "Content-Encoding": "identity", "x-amz-checksum-sha256": narChecksum(nar) };
		const url = new URL(objectUrl(cache, nar));
		url.searchParams.set("X-Amz-Expires", String(UPLOAD_AGE));
		const signed = await r2.sign(url, {
			method: "PUT",
			headers,
			aws: { signQuery: true, allHeaders: true, datetime },
		});
		uploads[nar] = { url: signed.url, headers };
	}
	return json({ uploads, expiresAt: new Date(now + UPLOAD_AGE * 1000).toISOString() });
}

/** A stored narinfo's `NarHash` and `NarSize`, which say which contents it signs for its store path. */
const contents = (text: string) => `${/^NarHash: (.*)$/m.exec(text)?.[1]} ${/^NarSize: (.*)$/m.exec(text)?.[1]}`;

/**
 * `{cache, narinfos: ["StorePath: ...", ...]}`: signs and stores each, once its NAR is in the same bucket, at the size
 * and checksum it names, and no bucket its readers ask names other contents for its path, since the first build of a
 * path stays the one served. A rewrite keeps the other keys' signatures of the same path, such as `nix.moq.dev-1`'s on
 * a release copied from moq's cache. A `public-ci` NAR uploaded before {@link UPLOAD_AGE} ago is copied onto itself first, so the
 * lifecycle never drops it long before its narinfo. Nothing is stored unless every one checks out; a storage failure
 * while storing may store some.
 */
async function narinfo(pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
	const cache = target(pusher, body);
	if (cache instanceof Response) return cache;
	const texts = body.narinfos;
	if (!Array.isArray(texts) || !texts.every((text) => typeof text === "string")) {
		return json({ error: 'Expected "narinfos": a list of narinfo texts.' }, 400);
	}
	const infos: NarInfo[] = [];
	for (const [i, text] of (texts as string[]).entries()) {
		try {
			infos.push(parseNarInfo(text));
		} catch (err) {
			return json({ error: `narinfos[${i}]: ${err instanceof Error ? err.message : String(err)}` }, 400);
		}
	}
	// Each path's contents and references, which its signatures cover, so a kept signature stays with the right entry.
	const named = new Map<string, string>();
	for (const info of infos) {
		const seen = named.get(info.hash);
		const signed = `${info.narHash} ${info.narSize} ${info.references.join(" ")}`;
		if (seen !== undefined && seen !== signed) {
			return json({ error: `The batch names two contents or reference sets for ${info.storePath}.` }, 400);
		}
		named.set(info.hash, signed);
	}

	const r2 = cache.writer;
	// NARs the lifecycle counts from long ago, which are copied onto themselves before any narinfo names them.
	const stale = new Set<string>();
	const missing = (
		await each(infos, async (info) => {
			const res = await r2.fetch(objectUrl(cache, info.url), {
				method: "HEAD",
				headers: { "x-amz-checksum-mode": "ENABLED" },
			});
			await discard(res);
			if (res.status !== 200 && res.status !== 404) {
				// A HEAD answer carries no body, so the same request as a one-byte GET asks again for R2's reason and whether the object is there.
				const again = await r2
					.fetch(objectUrl(cache, info.url), {
						headers: { "x-amz-checksum-mode": "ENABLED", Range: "bytes=0-0" },
					})
					.then(answer, (err) => `failed (${err})`);
				throw new Error(`${cache.name} answered ${res.status} to HEAD ${info.url}, then ${again} to a ranged GET`);
			}
			// The checksum R2 verified on upload, which a copy keeps: the bytes are the ones the key names.
			const whole =
				res.status === 200 &&
				Number(res.headers.get("Content-Length")) === info.fileSize &&
				res.headers.get("x-amz-checksum-sha256") === narChecksum(info.url);
			if (!whole) return info.url;
			const uploaded = Date.parse(res.headers.get("Last-Modified") ?? "");
			if (cache.kind === "public-ci" && !(now - uploaded < UPLOAD_AGE * 1000)) stale.add(info.url);
			return null;
		})
	).filter((url) => url !== null);
	if (missing.length > 0) {
		return json({ error: "Upload each NAR through its presigned URL before its narinfo.", missing }, 409);
	}

	// The other keys' signatures each path's narinfo in this bucket already carries, kept when it is rewritten.
	const kept = new Map<string, string[]>();
	// A release can outlive CI. An organization's writes consult only its own private bucket and public data.
	const conflictSources =
		cache.kind === "private"
			? [cache, ...pusher.publicBuckets]
			: cache.kind === "public-release"
				? [cache]
				: pusher.publicBuckets;
	const conflicts = (
		await each(infos, async (info) => {
			for (const other of conflictSources) {
				const res = await other.reader.fetch(objectUrl(other, `${info.hash}.narinfo`));
				if (res.status === 404) {
					await discard(res);
					continue;
				}
				if (res.status !== 200) {
					throw new Error(`${other.name} answered ${await answer(res)} to GET ${info.hash}.narinfo`);
				}
				const stored = await res.text();
				if (contents(stored) !== `${info.narHash} ${info.narSize}`) return info.storePath;
				if (other === cache) kept.set(info.hash, storedSignatures(stored, info));
			}
			return null;
		})
	).filter((path) => path !== null);
	if (conflicts.length > 0) {
		return json({ error: "The cache already serves other contents for these paths; drop them.", conflicts }, 409);
	}

	const gone = (await each([...stale], async (nar) => ((await touch(r2, cache, nar)) ? null : nar))).filter(
		(nar) => nar !== null,
	);
	if (gone.length > 0) {
		return json({ error: "Upload each NAR through its presigned URL before its narinfo.", missing: gone }, 409);
	}

	await each(infos, async (info) => {
		const res = await r2.fetch(objectUrl(cache, `${info.hash}.narinfo`), {
			method: "PUT",
			headers: { "Content-Type": "text/x-nix-narinfo" },
			body: await signNarInfo(info, cache.signingKey, kept.get(info.hash)),
		});
		if (res.status !== 200) throw new Error(`${cache.name} answered ${await answer(res)} to PUT ${info.hash}.narinfo`);
		await discard(res);
	});
	return json({ written: infos.map((info) => info.storePath) });
}

/**
 * Copies `key` onto itself. R2 stores the copy as a new upload, so nix-public-ci's lifecycle counts its 30 days from
 * now. False when no object is there.
 */
async function touch(r2: AwsClient, cache: Bucket, key: string): Promise<boolean> {
	// Keys match NAR or NARINFO, so the source needs no escaping.
	const res = await r2.fetch(objectUrl(cache, key), {
		method: "PUT",
		headers: { "x-amz-copy-source": `/${cache.name}/${key}` },
	});
	const text = await res.text();
	if (res.status === 404 && text.includes("<Code>NoSuchKey</Code>")) return false;
	// S3 may report a failed copy in a 200's body.
	if (res.status !== 200 || !text.includes("<CopyObjectResult")) {
		const code = errorCode(text);
		throw new Error(`${cache.name} answered ${res.status}${code ? ` (${code})` : ""} to copying ${key} onto itself`);
	}
	return true;
}

/**
 * `{hashes: ["<store path hash>", ...]}`, the paths a public build reused: in nix-public-ci, copies each one's NAR,
 * then its narinfo, onto themselves unless both were uploaded within {@link FRESH_AGE}, so the lifecycle keeps them
 * at least another 23 days, and answers `{hashes: {"<hash>": "refreshed"}}`. A path only nix-public-release holds
 * never expires and is answered `"release"`. A `409` names each path held in neither bucket or whose nix-public-ci
 * NAR or narinfo is gone, even if a release also holds it.
 */
async function refresh(pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
	const [release, ci] = pusher.publicBuckets;
	if (pusher.target !== ci) {
		return json({ error: `${pusher.repository} may push only to ${pusher.target.name}, which keeps every path.` }, 403);
	}
	const hashes = storeHashes(body);
	if (hashes instanceof Response) return hashes;
	const r2 = ci.writer;
	// Keep completed copies too, since later workers can encounter the same NAR.
	const copies = new Map<string, Promise<boolean>>();
	const outcomes = await each(hashes, async (hash) => {
		const key = `${hash}.narinfo`;
		const res = await r2.fetch(objectUrl(ci, key));
		if (res.status === 200) {
			const narinfoFresh = fresh(res, now);
			const { url } = parseNarInfo(await res.text());
			// Skip copies while both objects have at least 23 days left.
			if (narinfoFresh) {
				const nar = await probe(ci, r2, url);
				if (!nar) return [hash, "missing"] as const;
				if (fresh(nar, now)) return [hash, "refreshed"] as const;
			}
			// The NAR first, so a narinfo never outlives the NAR it names.
			let copy = copies.get(url);
			if (!copy) {
				copy = touch(r2, ci, url);
				copies.set(url, copy);
			}
			const held = (await copy) && (await touch(r2, ci, key));
			return [hash, held ? "refreshed" : "missing"] as const;
		}
		if (res.status !== 404) throw new Error(`nix-public-ci answered ${await answer(res)} to GET ${key}`);
		await discard(res);
		const copy = await probe(release, release.reader, key);
		return [hash, copy ? "release" : "missing"] as const;
	});
	const missing = outcomes.filter(([, outcome]) => outcome === "missing").map(([hash]) => hash);
	if (missing.length > 0) {
		return json({ error: "The cache no longer holds these paths; push them anew.", missing }, 409);
	}
	return json({ hashes: Object.fromEntries(outcomes) });
}

/**
 * How recently a nix-public-ci object must have been uploaded for a refresh to leave it as is: the 30-day lifecycle
 * still keeps it at least 23 days, and a path pushed on every build is copied about once a week.
 */
const FRESH_AGE = 7 * 24 * 60 * 60 * 1000;

/** Whether `res` reports a `Last-Modified` within {@link FRESH_AGE} of `now`; a missing or unparseable one is not. */
const fresh = (res: Response, now: number) => now - Date.parse(res.headers.get("Last-Modified") ?? "") <= FRESH_AGE;

/** The distinct store path hashes `body.hashes` names, at most {@link HASH_LIMIT}, else the refusal. */
function storeHashes(body: Record<string, unknown>): string[] | Response {
	const hashes = body.hashes;
	if (!Array.isArray(hashes) || !hashes.every((hash) => typeof hash === "string" && NARINFO.test(`${hash}.narinfo`))) {
		return json({ error: 'Expected "hashes": a list of store path hashes.' }, 400);
	}
	if (hashes.length > HASH_LIMIT) {
		return json({ error: `A request names at most ${HASH_LIMIT} paths; send the rest in another.` }, 413);
	}
	return [...new Set(hashes as string[])];
}

/**
 * `{cache, hashes: ["<store path hash>", ...]}`: answers `{missing: [...]}`, the paths the push needs to upload.
 */
async function missing(pusher: Pusher, body: Record<string, unknown>): Promise<Response> {
	const cache = target(pusher, body);
	if (cache instanceof Response) return cache;
	const hashes = storeHashes(body);
	if (hashes instanceof Response) return hashes;
	// A release ignores expiring CI. A CI push checks its own bucket first since its refresh needs both copies.
	const holders =
		cache.kind === "private"
			? [cache, ...pusher.publicBuckets]
			: cache.kind === "public-ci"
				? [cache, pusher.publicBuckets[0]]
				: [cache];
	// The first bucket holding the path's narinfo decides: a narinfo whose NAR is gone is pushed anew.
	const held = await each(hashes, async (hash) => {
		for (const holder of holders) {
			const copy = await serves(holder, hash);
			if (copy !== "absent") return copy === "whole";
		}
		return false;
	});
	return json({ missing: hashes.filter((_, i) => !held[i]) });
}

/** Metadata for a push probe. Only a confirmed miss lets the caller try another bucket. */
async function probe(cache: Bucket, r2: AwsClient, key: string): Promise<Response | null> {
	const res = await r2.fetch(objectUrl(cache, key), { method: "HEAD" });
	await discard(res);
	if (res.status === 404) return null;
	if (res.status !== 200) {
		const id = res.headers.get("x-amz-request-id") ?? res.headers.get("cf-ray");
		throw new Error(`${cache.name} answered ${res.status} to HEAD ${key}${id ? ` (request ${id})` : ""}`);
	}
	return res;
}

/**
 * Whether `cache` holds the narinfo of the path `hash` names and, in nix-public-ci, the NAR it names too: every write
 * stores or copies a NAR before its narinfo, so the lifecycle can expire the NAR a day before the narinfo, and a push
 * skipping that path would then fail its refresh until the narinfo expires too.
 */
async function serves(cache: Bucket, hash: string): Promise<"whole" | "narinfo" | "absent"> {
	const r2 = cache.reader;
	const key = `${hash}.narinfo`;
	if (cache.kind !== "public-ci") return (await probe(cache, r2, key)) ? "whole" : "absent";
	const res = await r2.fetch(objectUrl(cache, key));
	if (res.status !== 200) {
		if (res.status !== 404) throw new Error(`${cache.name} answered ${await answer(res)} to GET ${key}`);
		await discard(res);
		return "absent";
	}
	const { url } = parseNarInfo(await res.text());
	return (await probe(cache, r2, url)) ? "whole" : "narinfo";
}
