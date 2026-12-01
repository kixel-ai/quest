// The task result cache: the passes `quest run` recorded, so a run on any host skips a task or crate whose inputs a
// trusted run already passed. Two private Backblaze B2 buckets hold them, one per visibility, and nothing ever reads
// across: a public repository's passes live only in `tasks-public`, a private one's only in `tasks-private`.
//
//   POST /tasks/lookup   {repository, os, arch, units: [{task, crate, digest}]} -> {results: [{seconds, url} | null]}
//   POST /tasks/upload   {repository, os, arch, digest, result: pass}
//
// Each pass is stored at `<repository id>/<os>/<arch>/<task>/<crate or ->/<digest>.json`, so one repository's writer
// can never answer another's lookups, whatever digest it names. A lookup only asks B2 which passes exist and answers
// each hit with a presigned `GET` of its object, so no lookup holds any pass in the Worker's memory. Who may do what:
//
//   - A GitHub Actions OIDC token writes its own repository from a protected `main`, `nightly`, or `release` run
//     started by `push` or `schedule`. Any other run, such as a merge-queue candidate's, only reads, and only a public
//     repository's passes: a private repository's candidates look up through the queue runner.
//   - The merge queue's outer runner, holding the runner token, reads and writes any repository here: it records only
//     passes it verified and watched run outside the candidate's sandbox.
//   - A `quest login` token reads any repository its holder can read, and never writes.
//   - Anyone may read a public repository's passes without a credential.

import {
	parseTaskLookup,
	parseTaskUpload,
	type TaskHit,
	type TaskLookup,
	type TaskScope,
	type TaskUnit,
	type TaskVisibility,
} from "@kixel-ai/quest-core/core";
import type { AwsClient } from "aws4fetch";
import { Access, holds } from "./access";
import { Unknown } from "./auth";
import { amzDate, client, discard, ENDPOINT, each } from "./b2";
import * as oidc from "./oidc";
import * as records from "./records";

/** The bucket each visibility's passes live in. */
const BUCKET: Record<TaskVisibility, string> = { public: "tasks-public", private: "tasks-private" };

/** The largest lookup body: `TASK_LOOKUP_LIMIT` units of a few hundred bytes each. */
export const LOOKUP_LIMIT = 256 * 1024;

/** How long a hit's presigned download stays valid, in seconds: the caller fetches it right away. */
const DOWNLOAD_AGE = 15 * 60;

/** The B2 user metadata a stored pass carries its `seconds` in, so a lookup answers without reading the pass. */
const SECONDS = "x-amz-meta-seconds";

/** The protected branches whose runs record passes: only reviewed code lands there. */
const BRANCHES = new Set(["refs/heads/main", "refs/heads/nightly", "refs/heads/release"]);

/**
 * The events whose run on such a branch executes only that branch's code. `workflow_dispatch` takes inputs, such as a
 * revision to test, that no review covered, and `pull_request_target` and `workflow_run` act on a PR's behalf.
 */
const EVENTS = new Set(["push", "schedule"]);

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

/** Where one unit's pass lives in its repository's bucket. Every part matches a pattern core checks, so none escapes. */
const objectUrl = (visibility: TaskVisibility, repository: number, scope: TaskScope, unit: TaskUnit) =>
	`${ENDPOINT}/${BUCKET[visibility]}/${repository}/${scope.os}/${scope.arch}/${unit.task}/${unit.crate ?? "-"}/${unit.digest}.json`;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
	});

/** `token`'s SHA-256 in hex, as `sha256sum` prints it. */
async function hexSha256(token: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Who sent a request. */
type Caller =
	| { kind: "anonymous" }
	| { kind: "person"; githubId: number }
	| { kind: "job"; claims: oidc.Claims }
	| { kind: "runner" };

/** The caller `authorization` names, else the refusal: a credential that does not check out never reads as none. */
async function caller(env: Env, authorization: string | undefined, now: number): Promise<Caller | Response> {
	if (authorization === undefined) return { kind: "anonymous" };
	const token = /^Bearer (\S+)$/.exec(authorization)?.[1];
	if (token === undefined) return json({ error: "Expected `Authorization: Bearer <token>`, or none." }, 401);
	// Only an Actions token is a JWT; `quest login` and runner tokens are base64url without dots.
	if (token.includes(".")) {
		try {
			return { kind: "job", claims: await oidc.verify(authorization, now) };
		} catch (err) {
			if (err instanceof oidc.Refused) return json({ error: err.message }, 401);
			throw err;
		}
	}
	// The Worker holds only the runner token's hash, so its secrets alone write nothing.
	if ((await hexSha256(token)) === env.TASKS_RUNNER_TOKEN_SHA256.trim().toLowerCase()) return { kind: "runner" };
	let holder: records.Bearer | null;
	try {
		holder = await records.bearer(env, authorization, now);
	} catch (err) {
		if (!(err instanceof Unknown)) throw err;
		return json({ error: err.message }, 503, { "Retry-After": String(err.retryAfter) });
	}
	if (holder === null) return json({ error: "This token was never issued, or it was revoked." }, 401);
	return { kind: "person", githubId: holder.githubId };
}

/** A repository the App is installed on under an allowed account. */
interface Repo {
	id: number;
	visibility: TaskVisibility;
}

const INSTALLED = `FROM repositories r JOIN installations i ON i.id = r.installation_id
	JOIN accounts a ON a.github_id = i.account_id`;

const repo = (row: { id: number; private: number } | null): Repo | null =>
	row === null ? null : { id: row.id, visibility: row.private === 0 ? "public" : "private" };

/**
 * The repository `name` (lowercase `owner/repo`) whose passes `who` may read, or write when `write`, else the refusal.
 * A private repository the caller may not read answers as one Kixel Quest does not know, so a name reveals nothing.
 */
async function admit(env: Env, who: Caller, name: string, write: boolean): Promise<Repo | Response> {
	const unknown = () =>
		json({ error: `Kixel Quest keeps no task results for ${name} that this caller may read.` }, 404);

	if (who.kind === "job") {
		const { claims } = who;
		if (claims.repository.toLowerCase() !== name) {
			return json({ error: `An Actions token of ${claims.repository} reaches only its own passes.` }, 403);
		}
		// Under the account the App's installation is allowed for, since a transferred repository keeps its id.
		const found = repo(
			await env.DB.prepare(`SELECT r.id, r.private ${INSTALLED} WHERE r.id = ?1 AND a.github_id = ?2`)
				.bind(claims.repositoryId, claims.ownerId)
				.first<{ id: number; private: number }>(),
		);
		if (found === null) return json({ error: `The Kixel Quest App is not installed on ${claims.repository}.` }, 403);
		if ((claims.visibility === "public") !== (found.visibility === "public")) {
			return json({ error: `${claims.repository} changed visibility; ask again once Kixel Quest sees it.` }, 409);
		}
		const trusted = BRANCHES.has(claims.ref) && claims.protected && EVENTS.has(claims.event);
		if (!trusted && (write || found.visibility === "private")) {
			const runs = `a protected ${[...BRANCHES].map((ref) => ref.slice("refs/heads/".length)).join(", ")} run started by ${[...EVENTS].join(" or ")}`;
			return json(
				{
					error: write
						? `Only ${runs} records passes.`
						: `Only ${runs} reads a private repository's passes; its other runs look up through the queue runner.`,
				},
				403,
			);
		}
		return found;
	}

	if (write && who.kind !== "runner") {
		return who.kind === "anonymous"
			? json({ error: "Recording a pass takes a GitHub Actions OIDC token or the queue runner's token." }, 401)
			: json({ error: "A `quest login` token reads passes but never records them." }, 403);
	}
	// A repository deleted and made anew under the same name may leave its old row; GitHub's newer id is the live one.
	const found = repo(
		await env.DB.prepare(
			`SELECT r.id, r.private ${INSTALLED} WHERE lower(r.owner || '/' || r.name) = ?1 AND r.id > 0
			ORDER BY r.id DESC LIMIT 1`,
		)
			.bind(name)
			.first<{ id: number; private: number }>(),
	);
	if (found === null) return unknown();
	if (found.visibility === "public" || who.kind === "runner") return found;
	if (who.kind === "anonymous") return unknown();
	const reads = await env.DB.prepare(`SELECT 1 FROM repositories r WHERE r.id = ?2 AND ${holds(Access.read)}`)
		.bind(who.githubId, found.id)
		.first();
	return reads === null ? unknown() : found;
}

/** A request body parsed as JSON by `parse`, else the refusal. */
function body<T>(text: string, parse: (value: unknown) => T): T | Response {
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
		console.error("task cache storage unavailable", err);
		return json({ error: "Storage is unavailable; send the same request again shortly." }, 503, { "Retry-After": "5" });
	}
}

/** `POST /tasks/lookup`: each unit's hit, in the order asked, or null. */
export async function lookup(
	env: Env,
	authorization: string | undefined,
	text: string,
	now: number,
): Promise<Response> {
	const who = await caller(env, authorization, now);
	if (who instanceof Response) return who;
	const asked: TaskLookup | Response = body(text, parseTaskLookup);
	if (asked instanceof Response) return asked;
	const found = await admit(env, who, asked.repository, false);
	if (found instanceof Response) return found;
	const b2 = reader(env, found.visibility);
	const datetime = amzDate(now);
	return storage(async () => {
		const results = await each(asked.units, async (unit): Promise<TaskHit | null> => {
			const url = objectUrl(found.visibility, found.id, asked, unit);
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
		return json({ results });
	});
}

/** `POST /tasks/upload`: records one pass, replacing any recorded under the same key. */
export async function upload(
	env: Env,
	authorization: string | undefined,
	text: string,
	now: number,
): Promise<Response> {
	const who = await caller(env, authorization, now);
	if (who instanceof Response) return who;
	const sent = body(text, parseTaskUpload);
	if (sent instanceof Response) return sent;
	const found = await admit(env, who, sent.repository, true);
	if (found instanceof Response) return found;
	if (found.id !== sent.repositoryId || found.visibility !== sent.visibility) {
		return json(
			{
				error: `${sent.repository} is ${found.visibility} repository ${found.id} now, not the ${sent.visibility} ${sent.repositoryId} this run saw, so its pass is not recorded.`,
			},
			409,
		);
	}
	const { result } = sent;
	const unit = { task: result.task, crate: result.crate, digest: sent.digest };
	return storage(async () => {
		const res = await send(
			found.visibility,
			writer(env, found.visibility),
			objectUrl(found.visibility, found.id, sent, unit),
			{
				method: "PUT",
				headers: { "Content-Type": "application/json", [SECONDS]: String(result.seconds) },
				body: JSON.stringify(result),
			},
		);
		await discard(res);
		if (res.status !== 200) throw failed(found.visibility, res.status, `PUT ${unit.task}/${unit.digest}`);
		return json({ stored: true });
	});
}
