// GitHub Actions OIDC tokens: a job with `id-token: write` asks GitHub for a JWT naming its repository, ref, and event,
// signed by GitHub, which it sends here in place of a stored credential.

import { fromBase64 } from "./shared/crypto";

/** The issuer of every Actions token. */
export const ISSUER = "https://token.actions.githubusercontent.com";

/** The audience a job asks for (`core.getIDToken("kixel.quest")`), so a token minted for another service is refused. */
export const AUDIENCE = "kixel.quest";

const JWKS = `${ISSUER}/.well-known/jwks`;

/** How long GitHub's keys are kept before they are read again. */
const KEYS_AGE = 60 * 60 * 1000;

/** How often an unknown key id may read the keys again, so a stream of made-up ids cannot make every request a fetch. */
const KEYS_RETRY = 60 * 1000;

/** Clock skew allowed against GitHub's `nbf` and `exp`. */
const SKEW = 60 * 1000;

/** What a verified token says of its job. */
export interface Claims {
	/** `owner/name`. */
	repository: string;
	repositoryId: number;
	/** The owning account's id, which a transfer changes though the repository's id stays. */
	ownerId: number;
	/** `public`, `private`, or `internal`. */
	visibility: string;
	/** The full ref the job ran on, such as `refs/heads/main` or `refs/tags/v1`. */
	ref: string;
	/** Whether a branch or tag protection rule covers `ref`, so only reviewed code or an admin could put a run there. */
	protected: boolean;
	/** The event that started the workflow, such as `push`. */
	event: string;
}

/** A token refused, with why, for the caller to answer 401. */
export class Refused extends Error {}

let keys: { byId: Map<string, CryptoKey>; at: number } | null = null;

/** GitHub's signing keys, read again when older than {@link KEYS_AGE} or, at most once a {@link KEYS_RETRY}, for `kid`. */
async function key(kid: string, now: number): Promise<CryptoKey | undefined> {
	const stale = keys === null || now - keys.at >= KEYS_AGE || (!keys.byId.has(kid) && now - keys.at >= KEYS_RETRY);
	if (stale) {
		const res = await fetch(JWKS);
		if (!res.ok) throw new Error(`GitHub's OIDC keys answered ${res.status}`);
		const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
		const byId = new Map<string, CryptoKey>();
		for (const jwk of body.keys ?? []) {
			if (jwk.kty !== "RSA" || typeof jwk.kid !== "string") continue;
			const { kty, n, e } = jwk;
			byId.set(
				jwk.kid,
				await crypto.subtle.importKey(
					"jwk",
					{ kty, n, e },
					{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
					false,
					["verify"],
				),
			);
		}
		keys = { byId, at: now };
	}
	return keys?.byId.get(kid);
}

const fromBase64url = (text: string) => fromBase64(text.replaceAll("-", "+").replaceAll("_", "/"));

/** Decodes one JWT segment as a JSON object. */
function segment(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(new TextDecoder().decode(fromBase64url(text)));
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("Not a JWT.");
	return value as Record<string, unknown>;
}

/** The job a bearer `authorization` holding an Actions token names, once GitHub's signature and its claims check out. */
export async function verify(authorization: string | undefined, now: number): Promise<Claims> {
	const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization ?? "")?.[1];
	if (token === undefined) throw new Refused("Expected `Authorization: Bearer <GitHub Actions OIDC token>`.");
	const [head, body, signature] = token.split(".") as [string, string, string];
	let header: Record<string, unknown>;
	let claims: Record<string, unknown>;
	let sig: Uint8Array<ArrayBuffer>;
	try {
		header = segment(head);
		claims = segment(body);
		// `atob` throws on a length no base64 has, such as one character, which the pattern above allows.
		sig = fromBase64url(signature);
	} catch (err) {
		if (err instanceof Refused) throw err;
		throw new Refused("Not a JWT.");
	}
	if (header.alg !== "RS256" || typeof header.kid !== "string")
		throw new Refused("Not an RS256 token with a key id.");
	const signer = await key(header.kid, now);
	if (signer === undefined) throw new Refused("Not signed by a key GitHub publishes.");
	const signed = await crypto.subtle.verify(
		"RSASSA-PKCS1-v1_5",
		signer,
		sig,
		new TextEncoder().encode(`${head}.${body}`),
	);
	if (!signed) throw new Refused("GitHub's signature does not match.");

	if (claims.iss !== ISSUER) throw new Refused("Not issued by GitHub Actions.");
	const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!aud.includes(AUDIENCE)) throw new Refused(`Not minted for the \`${AUDIENCE}\` audience.`);
	if (typeof claims.exp !== "number" || claims.exp * 1000 + SKEW <= now) throw new Refused("The token expired.");
	if (typeof claims.nbf === "number" && claims.nbf * 1000 - SKEW > now)
		throw new Refused("The token is not valid yet.");
	const { repository, repository_id, repository_owner_id, repository_visibility, ref, ref_protected, event_name } =
		claims;
	const id = (value: unknown) =>
		typeof value === "string" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
	if (
		typeof repository !== "string" ||
		!/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repository) ||
		/[\/]\.\.?$/.test(repository) ||
		!id(repository_id) ||
		!id(repository_owner_id) ||
		(repository_visibility !== "public" &&
			repository_visibility !== "private" &&
			repository_visibility !== "internal") ||
		typeof ref !== "string" ||
		(ref_protected !== "true" && ref_protected !== "false") ||
		typeof event_name !== "string"
	) {
		throw new Refused("The token lacks a repository, ref, or event.");
	}
	return {
		repository,
		repositoryId: Number(repository_id),
		ownerId: Number(repository_owner_id),
		visibility: repository_visibility,
		ref,
		protected: ref_protected === "true",
		event: event_name,
	};
}
