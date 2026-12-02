// GitHub Actions OIDC tokens: a job with `id-token: write` asks GitHub for a JWT naming its repository and run, signed
// by GitHub, which it sends in place of a stored credential.

import { OIDC_AUDIENCE } from "@kixel-ai/quest-core/core";

/** The issuer of every Actions token. */
export const ISSUER = "https://token.actions.githubusercontent.com";

const JWKS = `${ISSUER}/.well-known/jwks`;

/** How long GitHub's keys are kept before they are read again. */
const KEYS_AGE = 60 * 60 * 1000;

/** How often an unknown key id may read the keys again, so a stream of made-up ids cannot make every request a fetch. */
const KEYS_RETRY = 60 * 1000;

/** Clock skew allowed against GitHub's `nbf` and `exp`. */
const SKEW = 60 * 1000;

/** The longest token read; GitHub's run to about 1.5 KB. */
const TOKEN_LIMIT = 16 * 1024;

/** What a verified token says of its job. */
export interface Claims {
	/** Lowercase `owner/repo`. */
	repository: string;
	/** The owning account's lowercase login. */
	owner: string;
	runId: number;
	attempt: number;
	/** The commit the job ran on: for a `pull_request` event, the test merge commit. */
	sha: string;
	/** The event that started the workflow, such as `push`. */
	event: string;
	/** The full ref the job ran on, such as `refs/heads/main`. */
	ref: string;
}

/** A token refused, with why, for the caller to answer 401. */
export class Refused extends Error {}

/** What a verifier reads: GitHub's keys over `fetch`, and the time. */
export interface VerifierOptions {
	fetch?: typeof fetch;
	now?: () => number;
}

/** Whether `token` is shaped like a JWT, as no static bearer token is. */
export const isJwt = (token: string): boolean => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

const decode = (segment: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(segment, "base64url"));

function object(segment: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
	} catch {
		throw new Refused("not a JWT");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("not a JWT");
	return value as Record<string, unknown>;
}

/** A verifier of Actions tokens, caching GitHub's signing keys. */
export function verifier(options: VerifierOptions = {}): (token: string) => Promise<Claims> {
	const get = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	let keys = new Map<string, CryptoKey>();
	let readAt = Number.NEGATIVE_INFINITY;
	let triedAt = Number.NEGATIVE_INFINITY;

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
	 * {@link KEYS_RETRY}. A failed read keeps the cached keys; a key unknown while a read may not run yet, or after a
	 * read failed, throws a plain error (retry later) rather than {@link Refused}, since GitHub may have just rotated.
	 */
	async function key(kid: string): Promise<CryptoKey> {
		const at = now();
		const cached = keys.get(kid);
		if ((cached === undefined || at - readAt >= KEYS_AGE) && at - triedAt >= KEYS_RETRY) {
			triedAt = at;
			try {
				keys = await read();
				readAt = at;
			} catch (error) {
				if (cached === undefined) throw error;
				console.error("re-reading GitHub's OIDC keys failed; using the cached ones", error);
				return cached;
			}
			const found = keys.get(kid);
			if (found === undefined) throw new Refused("not signed by a key GitHub publishes");
			return found;
		}
		if (cached === undefined)
			throw new Error(`key ${JSON.stringify(kid.slice(0, 64))} is unknown until GitHub's keys are read again`);
		return cached;
	}

	return async (token) => {
		if (token.length > TOKEN_LIMIT || !isJwt(token)) throw new Refused("not a JWT");
		const [head, body, signature] = token.split(".") as [string, string, string];
		const header = object(head);
		const claims = object(body);
		if (header.alg !== "RS256" || typeof header.kid !== "string")
			throw new Refused("not an RS256 token with a key id");
		const signer = await key(header.kid);
		const signed = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			signer,
			decode(signature),
			new TextEncoder().encode(`${head}.${body}`),
		);
		if (!signed) throw new Refused("GitHub's signature does not match");
		if (claims.iss !== ISSUER) throw new Refused("not issued by GitHub Actions");
		const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
		if (!aud.includes(OIDC_AUDIENCE)) throw new Refused(`not minted for the \`${OIDC_AUDIENCE}\` audience`);
		const at = now();
		if (typeof claims.exp !== "number" || claims.exp * 1000 + SKEW <= at) throw new Refused("the token expired");
		if (typeof claims.nbf === "number" && claims.nbf * 1000 - SKEW > at)
			throw new Refused("the token is not valid yet");
		const { repository, repository_owner, run_id, run_attempt, event_name, ref, sha } = claims;
		const id = (value: unknown) => typeof value === "string" && /^[1-9][0-9]{0,14}$/.test(value);
		if (
			typeof repository !== "string" ||
			typeof repository_owner !== "string" ||
			!id(run_id) ||
			!id(run_attempt) ||
			typeof event_name !== "string" ||
			typeof ref !== "string" ||
			typeof sha !== "string" ||
			!/^[0-9a-f]{40}$/.test(sha)
		)
			throw new Refused("the token lacks a repository, run, event, ref, or commit");
		return {
			repository: repository.toLowerCase(),
			owner: repository_owner.toLowerCase(),
			runId: Number(run_id),
			attempt: Number(run_attempt),
			sha,
			event: event_name,
			ref,
		};
	};
}
