import { nixCredential } from "../../cache/src/auth";
import { bucket, HOST, serve as serveCache } from "../../cache/src/nix";
import { json } from "../../cache/src/response";
import { tagGuarded } from "../../cache/src/tags";
import { Access, holds } from "./access";
import * as alert from "./alert";
import { Unknown } from "./auth";
import { sha256 } from "./crypto";
import { installationClient } from "./installation";
import type * as oidc from "./oidc";
import * as records from "./records";
import * as spend from "./spend";

export { refMatches, tagGuarded } from "../../cache/src/tags";
export { HOST };

/** How long a token's holder is trusted to read a private repository before their access is checked again. */
const GRANT_AGE = 60 * 1000;

/** Tokens, by hash, whose holder was last found reading a private repository, until when to trust that. */
const granted = new Map<string, { githubId: number; until: number }>();

/** Where the private cache's token comes from, for a request without one. */
const LOGIN =
	"The private cache takes the token `quest login` keeps in ~/.config/quest/login.json for https://kixel.quest, as the password in Nix's netrc-file: machine nix.kixel.quest login quest password <token>\n";

const READS_PRIVATE = `r.private = 1 AND ${holds(Access.read)}`;

/**
 * Null when `authorization` holds a token whose holder is a member of an account with a private repository here, else
 * the refusal. `nix-private` is one bucket, so such a member reads every account's private closures.
 */
async function admit(env: Env, authorization: string | undefined, now: number): Promise<Response | null> {
	const token = nixCredential(authorization);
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

const refused = new Map<string, number>();
const REFUSAL_AGE = 60 * 1000;

async function admitPush(env: Env, claims: oidc.Claims, now: number) {
	// Under the account the App's installation is allowed for, since a transferred repository keeps its id.
	const row = await env.DB.prepare(
		`SELECT r.private, r.installation_id, r.owner, r.name FROM repositories r
		JOIN installations i ON i.id = r.installation_id
		JOIN accounts a ON a.github_id = i.account_id WHERE r.id = ?1 AND a.github_id = ?2`,
	)
		.bind(claims.repositoryId, claims.ownerId)
		.first<{ private: number; installation_id: number; owner: string; name: string }>();
	if (row === null) return json({ error: `The Kixel Quest App is not installed on ${claims.repository}.` }, 403);
	if ((claims.visibility === "public") !== (row.private === 0)) {
		return json({ error: `${claims.repository} changed visibility; push again once Kixel Quest sees it.` }, 409);
	}
	return {
		async tagGuarded() {
			const key = `${claims.repositoryId} ${claims.ref}`;
			if ((refused.get(key) ?? 0) > now) return false;
			const guarded = await spend.charged(env, "nix", async () =>
				tagGuarded(
					await installationClient(env, row.installation_id, now),
					`/repos/${row.owner}/${row.name}`,
					claims.ref,
				),
			);
			for (const [kept, until] of refused) if (until <= now) refused.delete(kept);
			if (!guarded) refused.set(key, now + REFUSAL_AGE);
			return guarded;
		},
	};
}

/** Serves Nix through the legacy Worker's repository index until route cutover. */
export function serve(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const privateBucket = () => bucket(env, "NIX_B2_PRIVATE", "private", "nix-private", env.NIX_SIGNING_KEY_PRIVATE);
	return serveCache(request, env, ctx, {
		async read(authorization, now) {
			return (await admit(env, authorization, now)) ?? [privateBucket()];
		},
		async push(claims, now) {
			const allowed = await admitPush(env, claims, now);
			if (allowed instanceof Response || claims.visibility === "public") return allowed;
			return { ...allowed, privateBucket: privateBucket() };
		},
		lost: (error) =>
			alert.reportRequest({
				route: `${request.method} nix`,
				version: env.VERSION.id,
				ray: request.headers.get("cf-ray") ?? undefined,
				error,
				pager: "nix",
			}),
	});
}
