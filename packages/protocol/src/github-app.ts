// GitHub App credentials: the App's own JWT from the PKCS#1 key GitHub hands out, and installation tokens over a
// client pinned to api.github.com.

import { clockOffset } from "./clock";
import { base64url, fromBase64 } from "./crypto";
import { requestSignal } from "./request";

const utf8 = new TextEncoder();

/** Imports the RSA private key GitHub hands out for an App. */
function appKey(pem: string): Promise<CryptoKey> {
	return crypto.subtle.importKey("pkcs8", pkcs8(pkcs1(pem)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
		"sign",
	]);
}

/** The DER inside the PKCS#1 PEM GitHub hands out for an App's private key. */
function pkcs1(pem: string): Uint8Array {
	const match = /^-----BEGIN RSA PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END RSA PRIVATE KEY-----\s*$/.exec(pem);
	if (!match?.[1]) throw new Error("the App's private key is not a PKCS#1 PEM");
	return fromBase64(match[1]);
}

/** A DER element: its tag, its length, then its contents. */
function der(tag: number, contents: Uint8Array): Uint8Array<ArrayBuffer> {
	const length: number[] = [];
	for (let n = contents.length; n > 0; n >>>= 8) length.unshift(n & 0xff);
	const head = contents.length < 0x80 ? [tag, contents.length] : [tag, 0x80 | length.length, ...length];
	const out = new Uint8Array(head.length + contents.length);
	out.set(head);
	out.set(contents, head.length);
	return out;
}

// version 0, then the rsaEncryption AlgorithmIdentifier (OID 1.2.840.113549.1.1.1, NULL parameters).
const RSA_PREFIX = [
	0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/** WebCrypto imports only PKCS#8, so wrap the PKCS#1 key in a PrivateKeyInfo. */
function pkcs8(key: Uint8Array): Uint8Array<ArrayBuffer> {
	const octets = der(0x04, key);
	const info = new Uint8Array(RSA_PREFIX.length + octets.length);
	info.set(RSA_PREFIX);
	info.set(octets, RSA_PREFIX.length);
	return der(0x30, info);
}

/** A JWT that acts as the App itself for a few minutes. */
async function appJwt(appId: number, key: CryptoKey, now: number): Promise<string> {
	const seconds = Math.floor(now / 1000);
	const encode = (value: object) => base64url(utf8.encode(JSON.stringify(value)));
	// Backdated a minute against clock drift; GitHub refuses an expiry more than ten minutes out.
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 9 * 60, iss: appId })}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8.encode(unsigned));
	return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

const API = "https://api.github.com";

/** The least clock correction that makes a refused JWT worth signing again, within the minute it is backdated. */
const DRIFT = 30_000;

/** How long before an installation token's expiry it is minted anew, so no request carries one that lapses mid-flight. */
const MARGIN = 5 * 60 * 1000;

/** What an installation token may do: the repositories it reaches (all the installation's when absent) and its permissions. */
interface TokenScope {
	repositories?: readonly number[];
	/** Repository names (without owner) inside the installation, when their numeric IDs are not known. */
	repositoryNames?: readonly string[];
	permissions: Readonly<Record<string, "read" | "write">>;
}

/** A freshly minted GitHub App installation token and its ISO expiry timestamp. */
export interface MintedToken {
	token: string;
	expiresAt: string;
}

/** A GitHub App's REST access, pinned to api.github.com, as the App or one of its installations. */
export interface GitHubApp {
	/**
	 * `path` on api.github.com with `token`, answering any status. It never follows a redirect, which the caller sees
	 * as its 3xx answer: Workers support no `redirect: "error"`, and a moved repository's 301 names its new ID.
	 */
	request(
		path: string,
		token: string,
		init?: { method?: string; body?: object; signal?: AbortSignal },
	): Promise<Response>;
	/** A JWT acting as the App itself. */
	jwt(): Promise<string>;
	/** How far GitHub's clock runs ahead of this host's, in milliseconds, as its last answer said; 0 before one. */
	clockOffset(): number;
	/** Mint a fresh installation token for `scope` and return its value and ISO expiry timestamp. */
	mint(installation: number, scope: TokenScope): Promise<MintedToken>;
	/**
	 * An installation token for `scope`, cached per installation until {@link MARGIN} before it expires unless `fresh`
	 * or the cached one has another scope, so the cache holds one token per installation however many scopes ask.
	 */
	token(installation: number, scope: TokenScope, fresh?: boolean): Promise<string>;
}

/** The App `id` holding the PKCS#1 `pem` GitHub handed out, naming itself to GitHub as `userAgent`. */
export async function githubApp(options: {
	id: number;
	pem: string;
	userAgent: string;
	fetch?: typeof fetch;
	now?: () => number;
}): Promise<GitHubApp> {
	const { id, userAgent } = options;
	const get = options.fetch ?? ((input, init) => fetch(input, init));
	const now = options.now ?? (() => Date.now());
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("invalid GitHub App ID");
	const key = await appKey(options.pem);
	let offset = 0;
	const serverNow = () => now() + offset;
	const tokens = new Map<number, { scope: string; value: string; expires: number }>();

	const send: GitHubApp["request"] = async (path, token, init = {}) => {
		const url = new URL(path, API);
		if (url.origin !== API) throw new Error(`${path} is outside the GitHub API`);
		const response = await get(url, {
			method: init.method ?? "GET",
			body: init.body ? JSON.stringify(init.body) : undefined,
			redirect: "manual",
			signal: requestSignal(30_000, init.signal),
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"User-Agent": userAgent,
				"X-GitHub-Api-Version": "2022-11-28",
				...(init.body && { "Content-Type": "application/json" }),
			},
		});
		offset = clockOffset(response, now()) ?? offset;
		return response;
	};
	const jwt = () => appJwt(id, key, serverNow());
	const request: GitHubApp["request"] = async (path, token, init) => {
		const signedAt = offset;
		const response = await send(path, token, init);
		// GitHub refuses a JWT signed by a clock far from its own, and its refusal says the right time. Only a JWT starts
		// with the base64 of `{"`.
		if (response.status !== 401 || !token.startsWith("eyJ") || Math.abs(offset - signedAt) < DRIFT) return response;
		await response.body?.cancel();
		return send(path, await jwt(), init);
	};

	function scopeBody(scope: TokenScope) {
		return {
			...(scope.repositories && { repository_ids: scope.repositories }),
			...(scope.repositoryNames && { repositories: scope.repositoryNames }),
			permissions: scope.permissions,
		};
	}

	async function mint(installation: number, scope: TokenScope): Promise<MintedToken> {
		if (!Number.isSafeInteger(installation) || installation < 1) throw new Error("invalid installation ID");
		const response = await request(`/app/installations/${installation}/access_tokens`, await jwt(), {
			method: "POST",
			body: scopeBody(scope),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`GitHub installation token: HTTP ${response.status}`);
		}
		const minted = (await response.json()) as { token?: unknown; expires_at?: unknown };
		const expires = typeof minted.expires_at === "string" ? Date.parse(minted.expires_at) : Number.NaN;
		if (typeof minted.token !== "string" || minted.token === "" || !Number.isFinite(expires) || expires <= serverNow())
			throw new Error("GitHub returned no usable installation token");
		return { token: minted.token, expiresAt: minted.expires_at as string };
	}

	async function token(installation: number, scope: TokenScope, fresh = false): Promise<string> {
		if (!Number.isSafeInteger(installation) || installation < 1) throw new Error("invalid installation ID");
		const wanted = JSON.stringify(scopeBody(scope));
		const cached = tokens.get(installation);
		if (!fresh && cached?.scope === wanted && cached.expires > serverNow() + MARGIN) return cached.value;
		const minted = await mint(installation, scope);
		tokens.set(installation, { scope: wanted, value: minted.token, expires: Date.parse(minted.expiresAt) });
		return minted.token;
	}

	return { request, jwt, clockOffset: () => offset, mint, token };
}
