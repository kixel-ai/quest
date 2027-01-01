import { boundedBytes } from "@kixel-ai/quest-protocol/http";
import type { AwsClient } from "aws4fetch";
import {
	fingerprint,
	NAR,
	NARINFO,
	type NarInfo,
	narChecksum,
	parseNarInfo,
	signNarInfo,
	storedSignatures,
} from "../narinfo";
import * as oidc from "../oidc";
import { admitNixPush, admitNixTag } from "../policy";
import { retrying } from "../r2";
import { json, logError } from "../response";
import { amzDate, answer, discard, each, errorCode } from "../s3";
import { type Bucket, objectUrl, type PublicBuckets } from "./bucket";

/** Admission of a push's job, supplied by the Worker that serves the cache. */
export interface PushAccess {
	push(claims: oidc.Claims): Promise<{ privateBucket?: Bucket; tagGuarded(): Promise<boolean> } | Response>;
}

/** How long a presigned upload stays valid: long enough to start a large closure's NARs one after another. */
const UPLOAD_AGE = 60 * 60;

/** The largest push request: a list of keys or narinfos, never a NAR, which goes straight to R2. */
const PUSH_LIMIT = 1024 * 1024;

/** The most store path hashes one refresh or missing query names. */
const HASH_LIMIT = 1000;

/** A verified push: the job's repository, its write destination, and the public buckets to check for existing paths. */
interface Pusher {
	repository: string;
	publicBuckets: PublicBuckets;
	target: Bucket;
}

/**
 * Verifies the push's OIDC token and passes its JSON body and bucket selection to `handle`.
 */
export async function push(
	request: Request,
	publicBuckets: PublicBuckets,
	access: PushAccess,
	now: number,
	handle: (pusher: Pusher, body: Record<string, unknown>, now: number) => Promise<Response>,
): Promise<Response> {
	const claims = await oidc.verify(request.headers.get("Authorization") ?? undefined);
	if (claims instanceof Response) return claims;
	const admitted = admitNixPush(claims);
	if (admitted instanceof Response) return admitted;
	const allowed = await access.push(claims);
	if (allowed instanceof Response) return allowed;
	// A push fails whole on one failed R2 call, so it rides out R2's brief bursts of 5xx answers that reads fall back from.
	const retried = (bucket: Bucket): Bucket => ({
		...bucket,
		reader: retrying(bucket.reader),
		writer: retrying(bucket.writer),
	});
	const pushBuckets: PublicBuckets = [retried(publicBuckets[0]), retried(publicBuckets[1])];
	const target = {
		"public-release": pushBuckets[0],
		"public-ci": pushBuckets[1],
		private: allowed.privateBucket && retried(allowed.privateBucket),
	}[admitted.cache];
	if (target === undefined) return json({ error: "This GitHub owner has no private Nix bucket." }, 403);
	// Reject an invalid declaration before asking GitHub, and bound the actual stream below.
	const declared = request.headers.get("Content-Length");
	if (declared === null || !/^\d+$/.test(declared) || Number(declared) > PUSH_LIMIT) {
		const status = declared === null ? 411 : 413;
		return json({ error: `A push takes a Content-Length of at most ${PUSH_LIMIT} bytes.` }, status);
	}
	if (admitted.tag) {
		let guarded: boolean;
		try {
			guarded = await allowed.tagGuarded();
		} catch (err) {
			logError(`Reading ${claims.repository}'s tag rulesets failed`, err);
			return json({ error: `Kixel Quest could not read ${claims.repository}'s tag rulesets; push again.` }, 503);
		}
		const refused = admitNixTag(claims, guarded);
		if (refused !== null) return refused;
	}

	let body: unknown;
	try {
		const bytes = await boundedBytes(request, PUSH_LIMIT);
		if (bytes === null) return json({ error: `Over ${PUSH_LIMIT} bytes.` }, 413);
		if (bytes.length !== Number(declared)) return json({ error: "Incorrect Content-Length." }, 400);
		body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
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
export async function upload(pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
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

/**
 * `{cache, narinfos: ["StorePath: ...", ...]}`: signs and stores each, once its NAR is in the same bucket, at the size
 * and checksum it names, and no bucket its readers ask names other contents for its path, since the first build of a
 * path stays the one served. A rewrite keeps the other keys' signatures of the same path, such as `nix.moq.dev-1`'s on
 * a release copied from moq's cache. A `public-ci` NAR uploaded before {@link UPLOAD_AGE} ago is copied onto itself first, so the
 * lifecycle never drops it long before its narinfo. Nothing is stored unless every one checks out; a storage failure
 * while storing may store some.
 */
export async function narinfo(pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
	const cache = target(pusher, body);
	if (cache instanceof Response) return cache;
	const texts = body.narinfos;
	if (!Array.isArray(texts) || !texts.every((text) => typeof text === "string")) {
		return json({ error: 'Expected "narinfos": a list of narinfo texts.' }, 400);
	}
	const named = new Map<string, NarInfo>();
	for (const [i, text] of (texts as string[]).entries()) {
		try {
			const info = parseNarInfo(text);
			const seen = named.get(info.hash);
			if (!seen) named.set(info.hash, info);
			else if (fingerprint(seen) !== fingerprint(info)) {
				return json({ error: `The batch names two fingerprints for ${info.hash}.` }, 400);
			}
		} catch (err) {
			return json({ error: `narinfos[${i}]: ${err instanceof Error ? err.message : String(err)}` }, 400);
		}
	}
	const infos = [...named.values()];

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
				const signatures = storedSignatures(await res.text(), info);
				if (signatures === null) return info.storePath;
				if (other === cache) kept.set(info.hash, signatures);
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
export async function refresh(pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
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
export async function missing(pusher: Pusher, body: Record<string, unknown>): Promise<Response> {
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
