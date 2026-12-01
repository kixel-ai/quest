// The shared Nix binary cache at nix.kixel.quest, served from three private Backblaze B2 buckets, whose egress to
// Cloudflare is free:
//
//   nix-public-release   public closures from release tags and main, kept forever
//   nix-public-ci        public closures from main, which a lifecycle rule hides 30 days after their last upload
//   nix-private          private repositories' closures, kept forever
//
//   /nix-cache-info               the public cache: both public buckets, for anyone
//   /<hash>.narinfo               signed path metadata, pointing into nar/
//   /nar/<filehash>.nar.<ext>     a compressed archive, named by its own hash
//   /private/...                  the private cache: nix-private, then the public buckets, for a token from `quest login`
//                                 whose holder can read a private repository here, as Nix's `netrc-file` sends it
//
// Each data center keeps the public narinfos and NARs it served in its Cache API, for as long as their Cache-Control
// says; it never keeps a private answer.
//
// CI writes with its GitHub Actions OIDC token instead of a stored key (src/oidc.ts): `POST /push/upload` presigns a
// B2 `PUT` for each NAR, bound to the hash its key names, which the job uploads directly, since a Worker request body caps at 100 MB, then
// `POST /push/narinfo` has the Worker sign each path's metadata with the cache's key and store it, so no job ever
// holds a B2 write key or a signing key. `POST /push/missing` first names the paths a push must upload, so an unchanged
// closure uploads nothing. `POST /push/refresh` keeps the paths a public build reused in nix-public-ci by
// copying each object onto itself, which B2 stores as a new upload. A public repository's `main` or tag run writes the
// public buckets; a private repository's writes only nix-private.

import { AwsClient } from "aws4fetch";
import { Access, holds } from "./access";
import * as alert from "./alert";
import { Unknown } from "./auth";
import { sha256 } from "./crypto";
import type { Api } from "./github";
import { installationClient } from "./installation";
import { NAR, NARINFO, type NarInfo, narChecksum, parseNarInfo, signNarInfo, storedSignatures } from "./narinfo";
import * as oidc from "./oidc";
import * as records from "./records";
import * as spend from "./spend";

/** The host the cache answers on. */
export const HOST = "nix.kixel.quest";

const ENDPOINT = "https://s3.us-east-005.backblazeb2.com";
const REGION = "us-east-005";

/** A bucket a push names. */
export type Cache = "public-release" | "public-ci" | "private";

const BUCKET: Record<Cache, string> = {
	"public-release": "nix-public-release",
	"public-ci": "nix-public-ci",
	private: "nix-private",
};

/** Where each cache reads, in order: releases first since they never expire, and never nix-private for the public. */
const PUBLIC: Cache[] = ["public-release", "public-ci"];
const PRIVATE: Cache[] = ["private", ...PUBLIC];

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

/** The largest push request: a list of keys or narinfos, never a NAR, which goes straight to B2. */
const PUSH_LIMIT = 1024 * 1024;

/** The most store path hashes one refresh or missing query names: each costs up to three B2 requests, six at a time. */
const HASH_LIMIT = 1000;

/** How long a token's holder is trusted to read a private repository before their access is checked again. */
const GRANT_AGE = 60 * 1000;

/** The events whose `main` or tag runs may write: never `pull_request_target` or `workflow_run`, which act on a PR. */
const EVENTS = new Set(["push", "schedule", "workflow_dispatch", "release"]);

// No retries: a failed read is a miss now, not seconds of backoff while Nix waits, and a failed write fails the push.
const client = (accessKeyId: string, secretAccessKey: string) =>
	new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: REGION, retries: 0 });

/** The read-only key of `cache`'s bucket. A missing secret is a deploy error, which `secrets.required` catches. */
function reader(env: Env, cache: Cache): AwsClient {
	switch (cache) {
		case "public-release":
			return client(env.NIX_B2_PUBLIC_RELEASE_READ_KEY_ID, env.NIX_B2_PUBLIC_RELEASE_READ_KEY);
		case "public-ci":
			return client(env.NIX_B2_PUBLIC_CI_READ_KEY_ID, env.NIX_B2_PUBLIC_CI_READ_KEY);
		case "private":
			return client(env.NIX_B2_PRIVATE_READ_KEY_ID, env.NIX_B2_PRIVATE_READ_KEY);
	}
}

/** The read+write key of `cache`'s bucket. */
function writer(env: Env, cache: Cache): AwsClient {
	switch (cache) {
		case "public-release":
			return client(env.NIX_B2_PUBLIC_RELEASE_WRITE_KEY_ID, env.NIX_B2_PUBLIC_RELEASE_WRITE_KEY);
		case "public-ci":
			return client(env.NIX_B2_PUBLIC_CI_WRITE_KEY_ID, env.NIX_B2_PUBLIC_CI_WRITE_KEY);
		case "private":
			return client(env.NIX_B2_PRIVATE_WRITE_KEY_ID, env.NIX_B2_PRIVATE_WRITE_KEY);
	}
}

const objectUrl = (cache: Cache, key: string) => `${ENDPOINT}/${BUCKET[cache]}/${key}`;

/** Answers a request to {@link HOST}; `ctx` fills the edge cache once a public read is answered. */
export async function serve(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const now = Date.now();
	const path = new URL(request.url).pathname;
	if (request.method === "POST") {
		if (path === "/push/upload") return push(request, env, now, upload);
		if (path === "/push/narinfo") return push(request, env, now, narinfo);
		if (path === "/push/refresh") return push(request, env, now, refresh);
		if (path === "/push/missing") return push(request, env, now, missing);
		return json({ error: "Not a push endpoint." }, 404);
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
	}

	const isPrivate = path === "/private" || path.startsWith("/private/");
	if (isPrivate) {
		const refused = await admit(env, request.headers.get("Authorization") ?? undefined, now);
		if (refused !== null) return refused;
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
	// read from B2 once per data center. The private cache never reads or writes it: nothing it serves may reach a
	// caller another admission did not pass.
	const edge = isPrivate ? null : new Request(`https://${HOST}/${key}`);
	if (edge !== null) {
		const hit = await caches.default.match(edge);
		if (hit !== undefined) {
			if (request.method === "HEAD") {
				await discard(hit);
				return new Response(null, hit);
			}
			return new Response(hit.body, hit);
		}
	}

	let failed = false;
	for (const cache of isPrivate ? PRIVATE : PUBLIC) {
		const b2 = reader(env, cache);
		const url = objectUrl(cache, key);
		let response: Response;
		try {
			response = await b2.fetch(url, { method: request.method });
		} catch (error) {
			console.error(`Nix cache read unavailable: ${cache}/${key}`, error);
			failed = true;
			continue;
		}
		// A rejected signature or key is a deploy error; the account sets no download cap, so B2 has no other reason.
		if (response.status === 401 || response.status === 403) {
			await discard(response);
			throw new Error(`${BUCKET[cache]} rejected the read of ${key}: ${response.status}`);
		}
		if (response.status !== 200) {
			await discard(response);
			// Another bucket may still serve the path; an unavailable one is remembered for the answer if none does.
			if (response.status === 429 || response.status >= 500) {
				console.error(`Nix cache read unavailable: ${cache}/${key} answered ${response.status}`);
				failed = true;
			}
			continue;
		}

		const size = Number(response.headers.get("Content-Length") ?? Number.NaN);
		const etag = response.headers.get("ETag");
		if (!Number.isSafeInteger(size) || !etag) {
			await discard(response);
			throw new Error(`${cache}/${key} answered without a usable length and etag`);
		}
		const headers = {
			"Content-Type": nar ? "application/x-nix-nar" : "text/x-nix-narinfo",
			"Cache-Control": cacheControl(nar, 300),
			"Content-Length": String(size),
		};
		if (request.method === "HEAD" || !response.body) {
			await discard(response);
			return new Response(null, { headers });
		}
		if (edge !== null && size <= EDGE_LIMIT) ctx.waitUntil(keep(b2, url, edge, etag, headers));
		// A plain stream drops Content-Length, and with it Nix's check for a short body. The fixed-length stream keeps
		// it, and errors, rather than ends, if the resumed bytes don't add up. A failed pipe already errored `readable`.
		const { readable, writable } = new FixedLengthStream(size);
		// A body B2 fails past every resume pages, since Nix answers the reset connection by building, which no one sees.
		const lost = (error: unknown) =>
			alert.reportRequest({
				route: `${request.method} nix`,
				version: env.VERSION.id,
				ray: request.headers.get("cf-ray") ?? undefined,
				error,
				pager: "nix",
			});
		resume(b2, url, key, { body: response.body, size, etag, lost })
			.pipeTo(writable)
			.catch(() => {});
		return new Response(readable, { headers });
	}

	// A miss only once every bucket answered: Nix keeps a 404 for an hour whatever the headers say, so a bucket it could
	// not ask is a 503, which it retries and then skips the cache for briefly.
	if (failed) {
		// Paged, since Nix answers it only by building, which no one sees.
		const ray = request.headers.get("cf-ray") ?? undefined;
		const error = new Error(`no bucket that may hold ${key} could be read`);
		alert.reportRequest({ route: `${request.method} nix`, version: env.VERSION.id, ray, error, pager: "nix" });
		return new Response("Storage is unavailable.\n", {
			status: 503,
			headers: { "Cache-Control": "no-store", "Retry-After": "5" },
		});
	}
	return new Response("Not Found", { status: 404, headers: { "Cache-Control": cacheControl(false, 60) } });
}

/** The largest object the Cache API keeps; a larger NAR is read from B2 every time. */
const EDGE_LIMIT = 512 * 1000 * 1000;

/**
 * Keeps the public object at `url` in the data center's cache under `edge`, with the headers its answer sent. It reads
 * the object again rather than tee the answer, which would hold whatever the slower of Nix and the cache has not read
 * yet, up to a whole NAR, in the isolate's memory. Only the object answered, with `etag`, is kept.
 */
async function keep(b2: AwsClient, url: string, edge: Request, etag: string, headers: HeadersInit): Promise<void> {
	try {
		// Compared rather than sent as If-Match: aws4fetch signs every conditional header, and Cloudflare may drop one
		// from a subrequest, which B2 then refuses as a bad signature.
		const response = await b2.fetch(url);
		if (response.status !== 200 || !response.body || response.headers.get("ETag") !== etag) {
			await discard(response);
			throw new Error(`B2 answered ${response.status}, etag ${response.headers.get("ETag")} for ${etag}`);
		}
		await caches.default.put(edge, new Response(response.body, { headers }));
	} catch (error) {
		// Nothing waits on it: the read was answered, and the next one reads B2 again.
		console.error(`Nix cache edge fill failed: ${edge.url}`, error);
	}
}

/** Drops a body the Worker won't forward. One that already failed has nothing left to drop. */
async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => {});
}

/**
 * How many times one response resumes a body B2 fails to finish. The response already sent its status and length, so
 * the only other outcome is a reset connection, which Nix answers by disabling the whole cache for a minute.
 */
const RESUMES = 5;

/** `first`'s body, resumed from where it broke with a ranged read of the same object, up to {@link RESUMES} times. */
function resume(
	b2: AwsClient,
	url: string,
	key: string,
	first: { body: ReadableStream<Uint8Array>; size: number; etag: string; lost: (error: unknown) => void },
): ReadableStream<Uint8Array> {
	let reader = first.body.getReader();
	let sent = 0;
	let resumes = 0;
	let cancelled = false;

	return new ReadableStream({
		async pull(controller) {
			for (;;) {
				let chunk: ReadableStreamReadResult<Uint8Array> | undefined;
				try {
					chunk = await reader.read();
				} catch (error) {
					// Every byte already arrived; only the end of the stream was lost.
					if (sent === first.size) return controller.close();
					if (resumes++ >= RESUMES) {
						console.error(`Nix cache body failed at byte ${sent}, out of resumes: ${key}`, error);
						first.lost(error);
						return controller.error(error);
					}
					console.error(`Nix cache body read failed at byte ${sent}, resuming: ${key}`, error);
				}
				if (chunk?.done) return controller.close();
				if (chunk) {
					sent += chunk.value.byteLength;
					return controller.enqueue(chunk.value);
				}
				// Only the same object continues the stream: another etag ends the stream instead of splicing another
				// object's bytes. It is compared rather than sent as If-Match, which aws4fetch would sign and Cloudflare may
				// drop from a subrequest (Range it leaves unsigned).
				try {
					const next = await b2.fetch(url, { headers: { Range: `bytes=${sent}-` } });
					if (next.status !== 206 || !next.body) {
						await discard(next);
						throw new Error(`ranged read answered ${next.status}`);
					}
					if (next.headers.get("ETag") !== first.etag) {
						await discard(next);
						return controller.error(new Error(`object changed mid-read: ${key}`));
					}
					if (cancelled) return next.body.cancel();
					reader = next.body.getReader();
				} catch (error) {
					console.error(`Nix cache resume failed at byte ${sent}: ${key}`, error);
				}
			}
		},
		cancel(reason) {
			cancelled = true;
			return reader.cancel(reason);
		},
	});
}

/** Tokens, by hash, whose holder was last found reading a private repository, until when to trust that. */
const granted = new Map<string, { githubId: number; until: number }>();

/** The token Nix's `netrc-file` sends as Basic auth's password, or a bearer token. */
function credential(authorization: string | undefined): string | null {
	const bearer = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
	if (bearer !== undefined) return bearer;
	const basic = /^Basic ([A-Za-z0-9+/=]+)$/.exec(authorization ?? "")?.[1];
	if (basic === undefined) return null;
	let decoded: string;
	try {
		decoded = atob(basic);
	} catch {
		return null;
	}
	const colon = decoded.indexOf(":");
	return colon < 0 ? null : decoded.slice(colon + 1);
}

/** Where the private cache's token comes from, for a request without one. */
const LOGIN =
	"The private cache takes the token `quest login` keeps in ~/.config/quest/login.json for https://kixel.quest, as the password in Nix's netrc-file: machine nix.kixel.quest login quest password <token>\n";

const READS_PRIVATE = `r.private = 1 AND ${holds(Access.read)}`;

/**
 * Null when `authorization` holds a token whose holder is a member of an account with a private repository here, else
 * the refusal. `nix-private` is one bucket, so such a member reads every account's private closures.
 */
async function admit(env: Env, authorization: string | undefined, now: number): Promise<Response | null> {
	const token = credential(authorization);
	const headers = { "Cache-Control": "no-store", "WWW-Authenticate": `Basic realm="${HOST}"` };
	if (token === null) return new Response(LOGIN, { status: 401, headers });
	const hash = await sha256(token);
	const grant = granted.get(hash);
	if (grant !== undefined && grant.until > now) {
		// Only the admission is kept, since Nix asks for hundreds of paths at once: a revoked token, or a holder
		// who left every account with a private repository, is refused at once.
		const live = await env.DB.prepare(
			`SELECT 1 FROM record_tokens t WHERE t.hash = ?2 AND t.github_id = ?1
			AND EXISTS (SELECT 1 FROM repositories r WHERE ${READS_PRIVATE})`,
		)
			.bind(grant.githubId, hash)
			.first();
		if (live !== null) return null;
		granted.delete(hash);
	}

	let holder: Awaited<ReturnType<typeof records.bearer>>;
	try {
		holder = await records.bearer(env, `Bearer ${token}`, now);
	} catch (err) {
		// GitHub could not confirm the holder's membership: ask again, which a 401 would not invite.
		if (!(err instanceof Unknown)) throw err;
		return new Response(`${err.message}\n`, {
			status: 503,
			headers: { ...headers, "Retry-After": String(err.retryAfter) },
		});
	}
	if (holder === null)
		return new Response("This token was never issued, or it was revoked.\n", { status: 401, headers });
	const reads = await env.DB.prepare(`SELECT 1 FROM repositories r WHERE ${READS_PRIVATE} LIMIT 1`)
		.bind(holder.githubId)
		.first();
	if (reads === null) {
		return new Response("Only a member of an account with a private repository here reads the private cache.\n", {
			status: 403,
			headers: { "Cache-Control": "no-store" },
		});
	}
	for (const [held, { until }] of granted) if (until <= now) granted.delete(held);
	granted.set(hash, { githubId: holder.githubId, until: now + GRANT_AGE });
	return null;
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
	});

/** A ruleset as GitHub lists it, and the rules and ref conditions it reads back with them. */
interface Ruleset {
	id: number;
	target?: string;
	enforcement: string;
	conditions?: { ref_name?: { include?: string[]; exclude?: string[] } } | null;
	rules?: { type: string }[];
	/** Who may skip its rules; GitHub shows it only to a reader allowed to edit the ruleset, which the App is. */
	bypass_actors?: { actor_id: number | null; actor_type: string }[];
}

/** GitHub Actions' own App, whose token any writer's workflow on any branch holds. */
const ACTIONS_APP = 15368;

/**
 * Whether `actor` may bypass a tag ruleset without letting an ordinary writer create the tag: an organization or
 * enterprise owner, the repository's Admin or Maintain role, or an App other than GitHub Actions, whose key its
 * installer keeps. The Write role, teams, deploy keys, and anything newer are not.
 */
function trustedBypass(actor: { actor_id: number | null; actor_type: string }): boolean {
	switch (actor.actor_type) {
		case "OrganizationAdmin":
		case "EnterpriseOwner":
			return true;
		case "RepositoryRole":
			// GitHub's built-in roles: 2 is Maintain and 5 is Admin.
			return actor.actor_id === 2 || actor.actor_id === 5;
		case "Integration":
			return actor.actor_id !== null && actor.actor_id !== ACTIONS_APP;
		default:
			return false;
	}
}

/**
 * Whether GitHub's ref `pattern` matches `ref`, as its rulesets read fnmatch: `*` and `?` stop at `/`. Null for syntax
 * this does not read (`**`, classes, braces, escapes), which a caller must take the safe way.
 */
export function refMatches(pattern: string, ref: string): boolean | null {
	if (pattern === "~ALL") return true;
	if (/\*\*|[[\]{}\\~]/.test(pattern)) return null;
	const source = pattern
		.replace(/[.+^$|()]/g, "\\$&")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]");
	return new RegExp(`^${source}$`).test(ref);
}

/**
 * Whether the repository at `path`'s active tag rulesets, its organization's included, restrict both creating and
 * updating `ref` for everyone but a {@link trustedBypass} actor, so no ordinary writer could have put a run on it.
 * A ruleset that lets anyone else bypass it, or whose bypass list GitHub leaves out, guards nothing. Throws when
 * GitHub cannot say, so a failed read never admits a push.
 */
export async function tagGuarded(api: Api, path: string, ref: string): Promise<boolean> {
	const { items } = await api.all<Ruleset>(`${path}/rulesets?targets=tag&includes_parents=true&per_page=100`);
	const blocked = new Set<string>();
	for (const listed of items) {
		if (listed.enforcement !== "active" || (listed.target !== undefined && listed.target !== "tag")) continue;
		// The list leaves out each ruleset's conditions and rules.
		const ruleset = await api.get<Ruleset>(`${path}/rulesets/${listed.id}`);
		if (ruleset.enforcement !== "active" || ruleset.target !== "tag") continue;
		const names = ruleset.conditions?.ref_name;
		// An include pattern this cannot read matches nothing, and an exclude pattern it cannot read matches everything.
		if (!(names?.include ?? []).some((pattern) => refMatches(pattern, ref) === true)) continue;
		if ((names?.exclude ?? []).some((pattern) => refMatches(pattern, ref) !== false)) continue;
		if (ruleset.bypass_actors === undefined || !ruleset.bypass_actors.every(trustedBypass)) continue;
		for (const rule of ruleset.rules ?? []) blocked.add(rule.type);
	}
	return blocked.has("creation") && blocked.has("update");
}

/**
 * Tags found unguarded, by `<repository id> <ref>`, until when to keep refusing them without reading GitHub again, so
 * a tag run's repeated requests spend little. A guarded verdict is never kept: a ruleset loosened since must reach the
 * next request.
 */
const refused = new Map<string, number>();

/** How long an unguarded tag is refused without reading its rulesets again. */
const REFUSAL_AGE = 60 * 1000;

/** A verified push: the job's claims and the caches it may write. */
interface Pusher {
	claims: oidc.Claims;
	caches: Cache[];
}

/**
 * Checks a push's OIDC token, then hands its JSON body to `handle`: a protected `main` or release tag run of a
 * repository the App is installed on, started by a trusted event, writes the public caches if the repository is public,
 * else nix-private. A release tag is a `v*` one, or another its repository's tag rulesets restrict creating and moving.
 */
async function push(
	request: Request,
	env: Env,
	now: number,
	handle: (env: Env, pusher: Pusher, body: Record<string, unknown>, now: number) => Promise<Response>,
): Promise<Response> {
	let claims: oidc.Claims;
	try {
		claims = await oidc.verify(request.headers.get("Authorization") ?? undefined, now);
	} catch (err) {
		if (err instanceof oidc.Refused) return json({ error: err.message }, 401);
		throw err;
	}
	// A protection rule on the ref means only reviewed code, or an admin, put the run there: an unprotected tag is any
	// writer's to push. A `v*` tag is a release tag the organizations' shared ruleset lets only admins create or move
	// (the repository's managed ruleset). The ruleset's `v*` matches no `/`, so neither does this.
	const release = /^refs\/tags\/v[^/]*$/.test(claims.ref);
	const tag = !release && claims.ref.startsWith("refs/tags/");
	const ref = claims.ref === "refs/heads/main" || release || tag;
	if (!ref || !claims.protected || !EVENTS.has(claims.event)) {
		return json(
			{
				error: `Only a protected main or tag run started by ${[...EVENTS].join(", ")} pushes to the Nix cache.`,
			},
			403,
		);
	}
	// Under the account the App's installation is allowed for, since a transferred repository keeps its id.
	const row = await env.DB.prepare(
		`SELECT r.private, r.installation_id, r.owner, r.name FROM repositories r
		JOIN installations i ON i.id = r.installation_id
		JOIN accounts a ON a.github_id = i.account_id WHERE r.id = ?1 AND a.github_id = ?2`,
	)
		.bind(claims.repositoryId, claims.ownerId)
		.first<{ private: number; installation_id: number; owner: string; name: string }>();
	if (row === null) return json({ error: `The Kixel Quest App is not installed on ${claims.repository}.` }, 403);
	const isPublic = claims.visibility === "public";
	if (isPublic !== (row.private === 0)) {
		return json({ error: `${claims.repository} changed visibility; push again once Kixel Quest sees it.` }, 409);
	}
	// Required, since the runtime holds a body to its Content-Length, while a streamed one could run to 100 MB.
	const declared = request.headers.get("Content-Length");
	const length = Number(declared);
	if (declared === null || !Number.isSafeInteger(length) || length > PUSH_LIMIT) {
		const status = declared === null ? 411 : 413;
		return json({ error: `A push takes a Content-Length of at most ${PUSH_LIMIT} bytes.` }, status);
	}
	if (tag) {
		// `ref_protected` is also true for a tag a rule guards only against deletion, which any writer could create.
		const key = `${claims.repositoryId} ${claims.ref}`;
		let guarded = (refused.get(key) ?? 0) <= now ? null : false;
		if (guarded === null) {
			try {
				guarded = await spend.charged(env, "nix", async () =>
					tagGuarded(
						await installationClient(env, row.installation_id, now),
						`/repos/${row.owner}/${row.name}`,
						claims.ref,
					),
				);
			} catch (err) {
				console.error(`Reading ${claims.repository}'s tag rulesets failed`, err);
				return json({ error: `Kixel Quest could not read ${claims.repository}'s tag rulesets; push again.` }, 503);
			}
			for (const [kept, until] of refused) if (until <= now) refused.delete(kept);
			if (!guarded) refused.set(key, now + REFUSAL_AGE);
			else refused.delete(key);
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
			env,
			{ claims, caches: isPublic ? ["public-ci", "public-release"] : ["private"] },
			body as Record<string, unknown>,
			now,
		);
	} catch (err) {
		console.error(`Nix cache push failed for ${claims.repository}`, err);
		return json({ error: "Storage failed partway; send the same request again." }, 500);
	}
}

/** The cache a push body names, once its job may write it, else the refusal. */
function target(pusher: Pusher, body: Record<string, unknown>): Cache | Response {
	const cache = body.cache;
	if (cache !== "public-release" && cache !== "public-ci" && cache !== "private") {
		return json({ error: 'Expected "cache": "public-release", "public-ci", or "private".' }, 400);
	}
	if (!pusher.caches.includes(cache)) {
		return json({ error: `${pusher.claims.repository} may push only to ${pusher.caches.join(" or ")}.` }, 403);
	}
	return cache;
}

/** SigV4's timestamp for `now`, so a presigned URL's lifetime runs from the request's clock. */
const amzDate = (now: number) => new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");

/**
 * `{cache, nars: ["nar/<filehash>.nar.<ext>", ...]}`: a presigned `PUT`, valid {@link UPLOAD_AGE}, for each, bound to
 * the SHA-256 its key names and to no content encoding, so B2 refuses any other bytes and no URL can overwrite a stored
 * NAR with others.
 */
async function upload(env: Env, pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
	const cache = target(pusher, body);
	if (cache instanceof Response) return cache;
	const nars = body.nars;
	if (!Array.isArray(nars) || !nars.every((nar) => typeof nar === "string" && NAR.test(nar))) {
		return json({ error: 'Expected "nars": a list of "nar/<filehash>.nar.<ext>" keys.' }, 400);
	}
	const b2 = writer(env, cache);
	const datetime = amzDate(now);
	const uploads: Record<string, { url: string; headers: Record<string, string> }> = {};
	for (const nar of new Set(nars as string[])) {
		// Signed too, so an upload can't store an encoding that B2 would then serve and the Worker's reads would decode.
		const headers = { "Content-Encoding": "identity", "x-amz-checksum-sha256": narChecksum(nar) };
		const url = new URL(objectUrl(cache, nar));
		url.searchParams.set("X-Amz-Expires", String(UPLOAD_AGE));
		const signed = await b2.sign(url, { method: "PUT", headers, aws: { signQuery: true, allHeaders: true, datetime } });
		uploads[nar] = { url: signed.url, headers };
	}
	return json({ uploads, expiresAt: new Date(now + UPLOAD_AGE * 1000).toISOString() });
}

/** How many B2 requests a push keeps in flight: a Worker opens six connections at once. */
const PARALLEL = 6;

/** Runs `work` over `items`, {@link PARALLEL} at a time. */
async function each<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = [];
	for (let i = 0; i < items.length; i += PARALLEL)
		out.push(...(await Promise.all(items.slice(i, i + PARALLEL).map(work))));
	return out;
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
async function narinfo(env: Env, pusher: Pusher, body: Record<string, unknown>, now: number): Promise<Response> {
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

	const b2 = writer(env, cache);
	// NARs the lifecycle counts from long ago, which are copied onto themselves before any narinfo names them.
	const stale = new Set<string>();
	const missing = (
		await each(infos, async (info) => {
			const res = await b2.fetch(objectUrl(cache, info.url), {
				method: "HEAD",
				headers: { "x-amz-checksum-mode": "ENABLED" },
			});
			await discard(res);
			if (res.status !== 200 && res.status !== 404) {
				throw new Error(`${BUCKET[cache]} answered ${res.status} to HEAD ${info.url}`);
			}
			// The checksum B2 verified on upload, which a copy keeps: the bytes are the ones the key names.
			const whole =
				res.status === 200 &&
				Number(res.headers.get("Content-Length")) === info.fileSize &&
				res.headers.get("x-amz-checksum-sha256") === narChecksum(info.url);
			if (!whole) return info.url;
			const uploaded = Date.parse(res.headers.get("Last-Modified") ?? "");
			if (cache === "public-ci" && !(now - uploaded < UPLOAD_AGE * 1000)) stale.add(info.url);
			return null;
		})
	).filter((url) => url !== null);
	if (missing.length > 0) {
		return json({ error: "Upload each NAR through its presigned URL before its narinfo.", missing }, 409);
	}

	// The other keys' signatures each path's narinfo in this bucket already carries, kept when it is rewritten.
	const kept = new Map<string, string[]>();
	const conflicts = (
		await each(infos, async (info) => {
			// A release outranks nix-public-ci, which readers ask after it and which expires: a tag build racing main's
			// build of the same path still keeps its closure forever.
			for (const other of cache === "private"
				? PRIVATE
				: cache === "public-release"
					? ["public-release" as const]
					: PUBLIC) {
				const res = await reader(env, other).fetch(objectUrl(other, `${info.hash}.narinfo`));
				if (res.status === 404) {
					await discard(res);
					continue;
				}
				if (res.status !== 200) {
					await discard(res);
					throw new Error(`${BUCKET[other]} answered ${res.status} to GET ${info.hash}.narinfo`);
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

	const gone = (await each([...stale], async (nar) => ((await touch(b2, cache, nar)) ? null : nar))).filter(
		(nar) => nar !== null,
	);
	if (gone.length > 0) {
		return json({ error: "Upload each NAR through its presigned URL before its narinfo.", missing: gone }, 409);
	}

	const secret = cache === "private" ? env.NIX_SIGNING_KEY_PRIVATE : env.NIX_SIGNING_KEY_PUBLIC;
	await each(infos, async (info) => {
		const res = await b2.fetch(objectUrl(cache, `${info.hash}.narinfo`), {
			method: "PUT",
			headers: { "Content-Type": "text/x-nix-narinfo" },
			body: await signNarInfo(info, secret, kept.get(info.hash)),
		});
		await discard(res);
		if (res.status !== 200) throw new Error(`${BUCKET[cache]} answered ${res.status} to PUT ${info.hash}.narinfo`);
	});
	return json({ written: infos.map((info) => info.storePath) });
}

/**
 * Copies `key` onto itself. B2 stores the copy as a new upload, so nix-public-ci's lifecycle counts its 30 days from
 * now, and deletes the old copy a day later. False when no object is there.
 */
async function touch(b2: AwsClient, cache: Cache, key: string): Promise<boolean> {
	// Keys match NAR or NARINFO, so the source needs no escaping. B2, unlike S3, copies an object onto itself unchanged.
	const res = await b2.fetch(objectUrl(cache, key), {
		method: "PUT",
		headers: { "x-amz-copy-source": `/${BUCKET[cache]}/${key}` },
	});
	const text = await res.text();
	if (res.status === 404 && text.includes("<Code>NoSuchKey</Code>")) return false;
	// S3 may report a failed copy in a 200's body.
	if (res.status !== 200 || !text.includes("<CopyObjectResult")) {
		throw new Error(`${BUCKET[cache]} answered ${res.status} to copying ${key} onto itself`);
	}
	return true;
}

/**
 * `{hashes: ["<store path hash>", ...]}`, the paths a public build reused: copies each one's NAR, then its narinfo,
 * onto themselves in nix-public-ci, so the lifecycle keeps them another 30 days, and answers `{hashes: {"<hash>":
 * "refreshed"}}`. A path only nix-public-release holds never expires and is answered `"release"`. A `409` names each
 * path held in neither bucket or whose nix-public-ci copies did not both succeed, even if a release also holds it.
 */
async function refresh(env: Env, pusher: Pusher, body: Record<string, unknown>): Promise<Response> {
	if (!pusher.caches.includes("public-ci")) {
		return json({ error: `${pusher.claims.repository} may push only to nix-private, which keeps every path.` }, 403);
	}
	const hashes = storeHashes(body);
	if (hashes instanceof Response) return hashes;
	const b2 = writer(env, "public-ci");
	const outcomes = await each(hashes, async (hash) => {
		const key = `${hash}.narinfo`;
		const res = await b2.fetch(objectUrl("public-ci", key));
		if (res.status === 200) {
			// The NAR first, so a narinfo never outlives the NAR it names.
			const { url } = parseNarInfo(await res.text());
			const held = (await touch(b2, "public-ci", url)) && (await touch(b2, "public-ci", key));
			return [hash, held ? "refreshed" : "missing"] as const;
		}
		await discard(res);
		if (res.status !== 404) throw new Error(`nix-public-ci answered ${res.status} to GET ${key}`);
		const release = await reader(env, "public-release").fetch(objectUrl("public-release", key), { method: "HEAD" });
		await discard(release);
		if (release.status !== 200 && release.status !== 404) {
			throw new Error(`nix-public-release answered ${release.status} to HEAD ${key}`);
		}
		return [hash, release.status === 200 ? "release" : "missing"] as const;
	});
	const missing = outcomes.filter(([, outcome]) => outcome === "missing").map(([hash]) => hash);
	if (missing.length > 0) {
		return json({ error: "The cache no longer holds these paths; push them anew.", missing }, 409);
	}
	return json({ hashes: Object.fromEntries(outcomes) });
}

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
 * The buckets whose copy of a path spares a push to `cache` from uploading it, in the order asked: each bucket its
 * readers ask, except that a release asks only its own, since nix-public-ci expires. A CI push asks nix-public-ci
 * first, since its refresh needs both of that bucket's copies even when a release holds the path. A private push names
 * no reused path to refresh, so a path it leaves to nix-public-ci is uploaded to nix-private by its first push after no
 * public push keeps it any longer.
 */
const HOLDERS: Record<Cache, Cache[]> = {
	"public-release": ["public-release"],
	"public-ci": ["public-ci", "public-release"],
	private: PRIVATE,
};

/**
 * `{cache, hashes: ["<store path hash>", ...]}`: answers `{missing: [...]}`, the hashes whose narinfo no bucket in
 * {@link HOLDERS} for `cache` holds, in the order asked, which the push then uploads.
 */
async function missing(env: Env, pusher: Pusher, body: Record<string, unknown>): Promise<Response> {
	const cache = target(pusher, body);
	if (cache instanceof Response) return cache;
	const hashes = storeHashes(body);
	if (hashes instanceof Response) return hashes;
	// The first bucket holding the path's narinfo decides: a narinfo whose NAR is gone is pushed anew.
	const held = await each(hashes, async (hash) => {
		for (const holder of HOLDERS[cache]) {
			const copy = await serves(env, holder, hash);
			if (copy !== "absent") return copy === "whole";
		}
		return false;
	});
	return json({ missing: hashes.filter((_, i) => !held[i]) });
}

/**
 * Whether `cache` holds the narinfo of the path `hash` names and, in nix-public-ci, the NAR it names too: every write
 * stores or copies a NAR before its narinfo, so the lifecycle can hide the NAR a day before the narinfo, and a push
 * skipping that path would then fail its refresh until the narinfo expires too.
 */
async function serves(env: Env, cache: Cache, hash: string): Promise<"whole" | "narinfo" | "absent"> {
	const b2 = reader(env, cache);
	const key = `${hash}.narinfo`;
	const res = await b2.fetch(objectUrl(cache, key), { method: cache === "public-ci" ? "GET" : "HEAD" });
	if (res.status !== 200) {
		await discard(res);
		if (res.status === 404) return "absent";
		throw new Error(`${BUCKET[cache]} answered ${res.status} to ${cache === "public-ci" ? "GET" : "HEAD"} ${key}`);
	}
	if (cache !== "public-ci") {
		await discard(res);
		return "whole";
	}
	const { url } = parseNarInfo(await res.text());
	const nar = await b2.fetch(objectUrl(cache, url), { method: "HEAD" });
	await discard(nar);
	if (nar.status !== 200 && nar.status !== 404)
		throw new Error(`${BUCKET[cache]} answered ${nar.status} to HEAD ${url}`);
	return nar.status === 200 ? "whole" : "narinfo";
}
