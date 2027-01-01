import {
	parseTaskLookup,
	parseTaskUpload,
	TASK_ANONYMOUS_LOOKUP_LIMIT,
	TASK_CACHE_EVENTS_PATH,
	TASK_STORAGE,
	type TaskCacheEvent,
	type TaskHit,
	type TaskLookup,
	type TaskScope,
	type TaskUnit,
	type TaskUpload,
	type TaskVisibility,
	taskCacheTrusted,
	taskObjectPath,
} from "@kixel-ai/quest-protocol/task-cache";
import type { AwsClient } from "aws4fetch";
import { allowedOwner, type Caller, identify, type Owners, type Tokens, visibilityOf } from "./auth";
import { client } from "./b2";
import { json, logError, parseJson } from "./response";
import { amzDate, discard, each } from "./s3";

type Env = Record<`TASKS_B2_${"PUBLIC" | "PRIVATE"}_${"READ" | "WRITE"}_KEY${"" | "_ID"}`, string>;

/** Where to store passes after admission: the bucket of the scope's repository's visibility. */
interface Bucket {
	visibility: TaskVisibility;
}

/** The bucket each visibility's passes live in. */
const BUCKET: Record<TaskVisibility, string> = { public: "tasks-public", private: "tasks-private" };

/** How long a hit's presigned download stays valid, in seconds: the caller fetches it right away. */
const DOWNLOAD_AGE = 15 * 60;

/** The B2 user metadata a stored pass carries its `seconds` in, so a lookup answers without reading the pass. */
const SECONDS = "x-amz-meta-seconds";

const ANONYMOUS_CALLERS = ["gha-no-oidc", "fallback", "local"] as const;
type AnonymousCaller = (typeof ANONYMOUS_CALLERS)[number] | "none" | "other";

function anonymousCaller(value: string | undefined): AnonymousCaller {
	if (value === undefined || value === "") return "none";
	return (ANONYMOUS_CALLERS as readonly string[]).includes(value) ? (value as AnonymousCaller) : "other";
}

function authKind(who: Caller): "oidc" | "org" | "runner" | "anonymous" {
	if (who.kind === "job") return "oidc";
	if (who.kind === "reader") return "org";
	return who.kind;
}

/** The read-only key of `visibility`'s bucket. A missing secret is a deploy error, which `secrets.required` catches. */
function reader(env: Env, visibility: TaskVisibility): AwsClient {
	return visibility === "public"
		? client(env.TASKS_B2_PUBLIC_READ_KEY_ID, env.TASKS_B2_PUBLIC_READ_KEY)
		: client(env.TASKS_B2_PRIVATE_READ_KEY_ID, env.TASKS_B2_PRIVATE_READ_KEY);
}

/** The read+write key of `visibility`'s bucket. */
function writer(env: Env, visibility: TaskVisibility): AwsClient {
	return visibility === "public"
		? client(env.TASKS_B2_PUBLIC_WRITE_KEY_ID, env.TASKS_B2_PUBLIC_WRITE_KEY)
		: client(env.TASKS_B2_PRIVATE_WRITE_KEY_ID, env.TASKS_B2_PRIVATE_WRITE_KEY);
}

/** Where one unit's pass lives in its repository's bucket. */
function objectUrl(visibility: TaskVisibility, scope: TaskScope, unit: TaskUnit): string {
	return `${TASK_STORAGE}${taskObjectPath(visibility, scope, unit)}`;
}

/** B2 could not answer now; the caller retries rather than run everything. */
class Unavailable extends Error {}

/** A B2 answer other than the ones each call expects: a refused key is a deploy error, else B2 is unavailable. */
function failed(visibility: TaskVisibility, status: number, what: string): Error {
	const message = `${BUCKET[visibility]} answered ${status} to ${what}`;
	return status === 429 || status >= 500 ? new Unavailable(message) : new Error(message);
}

/** `b2`'s answer to `init` at `url`; a request B2 never answered, such as over a reset connection, is an outage. */
async function send(visibility: TaskVisibility, b2: AwsClient, url: string, init: RequestInit): Promise<Response> {
	try {
		return await b2.fetch(url, init);
	} catch (err) {
		throw new Unavailable(`${BUCKET[visibility]} did not answer ${init.method}: ${(err as Error).message}`);
	}
}

/** Runs `work`, answering a B2 outage as a 503 to retry. */
async function storage(work: () => Promise<Response>): Promise<Response> {
	try {
		return await work();
	} catch (err) {
		if (!(err instanceof Unavailable)) throw err;
		logError("task cache storage unavailable", err);
		return json({ error: "Storage is unavailable; send the same request again shortly." }, 503, {
			"Retry-After": "5",
		});
	}
}

/** `POST /tasks/lookup`: each unit's hit, in the order asked, or null. */
async function fetchPasses(
	env: Env,
	found: Bucket,
	asked: TaskLookup,
	now: number,
	report?: (results: (TaskHit | null)[]) => void,
): Promise<Response> {
	const b2 = reader(env, found.visibility);
	const datetime = amzDate(now);
	return storage(async () => {
		const results = await each(asked.units, async (unit): Promise<TaskHit | null> => {
			const url = objectUrl(found.visibility, asked, unit);
			const res = await send(found.visibility, b2, url, { method: "HEAD" });
			await discard(res);
			if (res.status === 404) return null;
			if (res.status !== 200) throw failed(found.visibility, res.status, `HEAD ${unit.task}/${unit.digest}`);
			// Only this Worker writes the bucket, always with the metadata, so an object without it is corrupt: a miss,
			// which the next trusted run's upload replaces.
			const header = res.headers.get(SECONDS);
			const seconds = header === null || header === "" ? Number.NaN : Number(header);
			if (!Number.isFinite(seconds) || seconds < 0) {
				console.error("task cache object without its seconds", url);
				return null;
			}
			// Pinned to the version this answered for, so the pass a later upload replaces it with never pairs with these
			// seconds. B2 versions every object.
			const version = res.headers.get("x-amz-version-id");
			if (version === null) throw new Error(`${BUCKET[found.visibility]} named no version for ${url}`);
			const signed = new URL(url);
			signed.searchParams.set("versionId", version);
			signed.searchParams.set("X-Amz-Expires", String(DOWNLOAD_AGE));
			return { seconds, url: (await b2.sign(signed, { method: "GET", aws: { signQuery: true, datetime } })).url };
		});
		report?.(results);
		return json({ results });
	});
}

/** Send one lookup event without delaying its response or retransmitting a possibly committed insert. */
async function reportLookup(token: string, event: TaskCacheEvent): Promise<void> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(new DOMException("Metrics ingest timed out", "TimeoutError")), 10_000);
	try {
		const response = await fetch(`https://kixel.quest${TASK_CACHE_EVENTS_PATH}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify(event),
			redirect: "manual",
			signal: timeout.signal,
		});
		await discard(response);
		if (!response.ok) throw new Error(`ingest answered HTTP ${response.status}`);
	} catch (error) {
		logError("Task cache lookup metrics failed", error);
	} finally {
		clearTimeout(timer);
	}
}

/** `POST /tasks/upload`: records one pass, replacing any recorded under the same key. */
async function storePass(env: Env, found: Bucket, sent: TaskUpload): Promise<Response> {
	const { result } = sent;
	const unit = { task: result.task, crate: result.crate, digest: sent.digest };
	return storage(async () => {
		const res = await send(found.visibility, writer(env, found.visibility), objectUrl(found.visibility, sent, unit), {
			method: "PUT",
			headers: { "Content-Type": "application/json", [SECONDS]: String(result.seconds) },
			body: JSON.stringify(result),
		});
		await discard(res);
		if (res.status !== 200) throw failed(found.visibility, res.status, `PUT ${unit.task}/${unit.digest}`);
		return json({ stored: true });
	});
}

/** Authorizes the single bucket a caller may use for this request. */
function admit(
	env: Owners,
	who: Caller,
	scope: TaskScope & { visibility?: TaskVisibility },
	write: boolean,
): Bucket | Response {
	const { repository, visibility } = scope;
	const owner = allowedOwner(env, repository);
	const unknown = () => json({ error: `No task results for ${repository} that this caller may read.` }, 404);
	if (owner === undefined) return unknown();
	if (who.kind === "runner") {
		if (visibility === undefined) return json({ error: "Runner requests require visibility." }, 400);
		return { visibility };
	}
	if (who.kind === "job") {
		const { claims } = who;
		if (claims.repository.toLowerCase() !== repository) {
			return json({ error: `An Actions token of ${claims.repository} reaches only its own passes.` }, 403);
		}
		const signed = visibilityOf(claims);
		if (visibility !== undefined && visibility !== signed) {
			return json({ error: `Request visibility does not match the Actions token for ${repository}.` }, 409);
		}
		if ((write || signed === "private") && !taskCacheTrusted(claims)) {
			return json(
				{
					error:
						"Only a protected push or schedule on main, nightly, or stable, or a protected push to quest-queue/<main|nightly|stable>/candidate, may write or read private passes with OIDC.",
				},
				403,
			);
		}
		return { visibility: signed };
	}
	if (visibility === "private") {
		return who.kind === "reader" && who.orgs.has(owner) ? { visibility } : unknown();
	}
	return { visibility: "public" };
}

/** An address's network: an IPv6 caller holds at least a whole /64. */
export function network(ip: string): string {
	if (!ip.includes(":")) return ip;
	// The URL parser normalizes case, leading zeros and embedded dotted quads.
	const address = new URL(`http://[${ip}]`).hostname.slice(1, -1);
	if (/^::ffff:[\da-f]+:[\da-f]+$/.test(address)) {
		// IPv4-mapped addresses share the original IPv4 quota.
		return address
			.slice(7)
			.split(":")
			.flatMap((part) => {
				const word = Number.parseInt(part, 16);
				return [word >> 8, word & 255];
			})
			.join(".");
	}
	const [head = [], tail = []] = address.split("::").map((part) => (part === "" ? [] : part.split(":")));
	// `::` stands for however many zero groups complete the eight.
	const zeros = Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0");
	return [...head, ...zeros, ...tail].slice(0, 4).join(":");
}

/** Looks up version-pinned download URLs for this caller's requested passes. */
export async function lookup(
	env: Env & Tokens & { TASK_CACHE_EVENTS_TOKEN: string; ANONYMOUS_LOOKUPS: RateLimit },
	authorization: string | undefined,
	text: string,
	now: number,
	ctx: Pick<ExecutionContext, "waitUntil">,
	ip: string,
	caller?: string,
): Promise<Response> {
	const who = await identify(env, authorization);
	if (who instanceof Response) return who;
	const asked = parseJson(text, parseTaskLookup);
	if (asked instanceof Response) return asked;
	const bucket = admit(env, who, asked, false);
	if (bucket instanceof Response) return bucket;
	const anonymous = who.kind === "anonymous";
	if (anonymous) {
		// A status the CLI misses on, as over the rate, rather than one that fails its run.
		if (asked.units.length > TASK_ANONYMOUS_LOOKUP_LIMIT)
			return json({ error: `A lookup without a credential names up to ${TASK_ANONYMOUS_LOOKUP_LIMIT} units.` }, 429);
		if (!(await env.ANONYMOUS_LOOKUPS.limit({ key: network(ip) })).success)
			return json({ error: "Too many lookups without a credential; try again in a minute." }, 429, {
				"Retry-After": "60",
			});
	}
	const report = async (results: (TaskHit | null)[]) => {
		// Over every caller, so many addresses cannot fill the event store.
		if (anonymous && !(await env.ANONYMOUS_LOOKUPS.limit({ key: "events" })).success) return;
		await reportLookup(env.TASK_CACHE_EVENTS_TOKEN, {
			repository: asked.repository,
			authenticated: !anonymous,
			units: asked.units.map(({ task }, i) => ({ task, seconds: results[i]?.seconds ?? null })),
		});
	};
	return fetchPasses(env, bucket, asked, now, (results) => {
		const kind = authKind(who);
		console.log({
			event: "task_cache_lookup",
			auth_kind: kind,
			...(kind === "anonymous" ? { anonymous_caller: anonymousCaller(caller) } : {}),
			allowed_org: allowedOwner(env, asked.repository) !== undefined,
			lookups: results.length,
			hits: results.filter((result) => result !== null).length,
			misses: results.filter((result) => result === null).length,
		});
		ctx.waitUntil(report(results));
	});
}

/** Records a pass from a protected GitHub job or the outer queue runner. */
export async function upload(env: Env & Tokens, authorization: string | undefined, text: string): Promise<Response> {
	const who = await identify(env, authorization);
	if (who instanceof Response) return who;
	if (who.kind === "reader") return json({ error: "Organization tokens may read passes only." }, 403);
	if (who.kind === "anonymous") return json({ error: "Recording a pass requires an Actions or runner token." }, 401);
	const asked = parseJson(text, parseTaskUpload);
	if (asked instanceof Response) return asked;
	const bucket = admit(env, who, asked, true);
	return bucket instanceof Response ? bucket : storePass(env, bucket, asked);
}
