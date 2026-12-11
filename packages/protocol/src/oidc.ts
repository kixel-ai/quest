// GitHub Actions OIDC tokens: a job with `id-token: write` asks GitHub for a JWT naming its repository, ref, and run,
// signed by GitHub, which it sends in place of a stored credential.

import { fromBase64 } from "./crypto";

/** The issuer of every Actions token. */
export const ISSUER = "https://token.actions.githubusercontent.com";

/** The audience a job asks its token for to use the cache (`core.getIDToken("kixel.quest")`). */
export const OIDC_AUDIENCE = "kixel.quest";

/**
 * The audience a job asks its token for to post to `/ingest/ci`: apart from the cache's, so a token sent to another
 * collector can never write the cache.
 */
export const CI_AUDIENCE = "kixel.quest/ci";

const JWKS = `${ISSUER}/.well-known/jwks`;

/** How long GitHub's keys are kept before they are read again. */
const KEYS_AGE = 60 * 60 * 1000;

/** How often an unknown key id may read the keys again, so a stream of made-up ids cannot make every request a fetch. */
const KEYS_RETRY = 60 * 1000;

/** Clock skew allowed against GitHub's `nbf` and `exp`. */
const SKEW = 60 * 1000;

/** The longest token read; GitHub's run to about 1.5 KB. */
const TOKEN_LIMIT = 16 * 1024;

/** A token refused, with why, for the caller to answer 401. */
export class Refused extends Error {}

/** GitHub's keys could not settle a token now, for the caller to answer a retry-later status. */
export class Unavailable extends Error {}

/** Whether `token` is shaped like a JWT, as no static bearer token is. */
export const isJwt = (token: string): boolean => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

/** Decodes unpadded base64url; `atob` throws on a length no base64 has, such as one character. */
const fromBase64url = (text: string): Uint8Array<ArrayBuffer> =>
	fromBase64(text.replaceAll("-", "+").replaceAll("_", "/"));

/** Decodes one JWT segment as a JSON object. */
function object(segment: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder().decode(fromBase64url(segment)));
	} catch {
		throw new Refused("not a JWT");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("not a JWT");
	return value as Record<string, unknown>;
}

/** What a verifier accepts and reads: one audience, its caller's claims, GitHub's keys over `fetch`, and the time. */
export interface VerifierOptions<C> {
	audience: string;
	/** The caller's claims from a signed, unexpired payload, throwing {@link Refused} when they are missing or malformed. */
	claims(payload: Record<string, unknown>): C;
	fetch?: typeof fetch;
	now?: () => number;
}

/** A verifier of Actions tokens minted for one audience, caching GitHub's signing keys. */
export function verifier<C>(options: VerifierOptions<C>): (token: string) => Promise<C> {
	const { audience, claims: parse } = options;
	const get = options.fetch ?? ((input, init) => fetch(input, init));
	// Read at each call, not captured here, so a test faking the clock after import still governs it.
	const now = options.now ?? (() => Date.now());
	let keys = new Map<string, CryptoKey>();
	let readAt = Number.NEGATIVE_INFINITY;
	let triedAt = Number.NEGATIVE_INFINITY;
	let reading: Promise<void> | null = null;

	async function read(): Promise<Map<string, CryptoKey>> {
		const response = await get(JWKS, { signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new Error(`GitHub's OIDC keys answered HTTP ${response.status}`);
		const body = (await response.json()) as { keys?: { kty?: string; kid?: string; n?: string; e?: string }[] };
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
		return byId;
	}

	/**
	 * GitHub's key `kid`, reading the keys again when they are older than {@link KEYS_AGE} or lack it, at most once a
	 * {@link KEYS_RETRY}. Every request wanting fresher keys awaits the read in flight, so a cold isolate's concurrent
	 * requests share its first read. A failed read keeps the cached keys; a key unknown while a read may not run yet, or
	 * after a read failed, throws {@link Unavailable} rather than {@link Refused}, since GitHub may have just rotated.
	 */
	async function key(kid: string): Promise<CryptoKey> {
		const at = now();
		const cached = keys.get(kid);
		const stale = cached === undefined || at - readAt >= KEYS_AGE;
		if (stale && reading === null && at - triedAt >= KEYS_RETRY) {
			triedAt = at;
			reading = read()
				.then((read) => {
					keys = read;
					readAt = at;
				})
				.finally(() => {
					reading = null;
				});
		}
		if (stale && reading !== null) {
			try {
				await reading;
			} catch (error) {
				if (cached === undefined) throw new Unavailable("reading GitHub's OIDC keys failed", { cause: error });
				console.error("re-reading GitHub's OIDC keys failed; using the cached ones", error);
				return cached;
			}
			const found = keys.get(kid);
			if (found === undefined) throw new Refused("not signed by a key GitHub publishes");
			return found;
		}
		if (cached === undefined)
			throw new Unavailable(
				`key ${JSON.stringify(kid.slice(0, 64))} is unknown until GitHub's keys are read again`,
			);
		return cached;
	}

	return async (token) => {
		if (token.length > TOKEN_LIMIT || !isJwt(token)) throw new Refused("not a JWT");
		const [head, body, signature] = token.split(".") as [string, string, string];
		const header = object(head);
		const payload = object(body);
		let sig: Uint8Array<ArrayBuffer>;
		try {
			sig = fromBase64url(signature);
		} catch {
			throw new Refused("not a JWT");
		}
		if (header.alg !== "RS256" || typeof header.kid !== "string")
			throw new Refused("not an RS256 token with a key id");
		const signer = await key(header.kid);
		const signed = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			signer,
			sig,
			new TextEncoder().encode(`${head}.${body}`),
		);
		if (!signed) throw new Refused("GitHub's signature does not match");
		if (payload.iss !== ISSUER) throw new Refused("not issued by GitHub Actions");
		const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		if (!aud.includes(audience)) throw new Refused(`not minted for the \`${audience}\` audience`);
		const at = now();
		if (typeof payload.exp !== "number" || payload.exp * 1000 + SKEW <= at) throw new Refused("the token expired");
		if (typeof payload.nbf === "number" && payload.nbf * 1000 - SKEW > at)
			throw new Refused("the token is not valid yet");
		return parse(payload);
	};
}
