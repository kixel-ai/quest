import { base64url, fromBase64, seal, unseal } from "./crypto";
import { Api } from "./github";

/** Mint a new installation token this long before GitHub's expiry, so one handed out lasts at least that long. */
const TOKEN_MARGIN = 5 * 60 * 1000;

const utf8 = new TextEncoder();

/** The App's id and webhook secret, and its private key ready to sign; null on a fresh deployment. */
export interface Credentials {
	appId: number;
	webhookSecret: string;
	key: CryptoKey;
}

/**
 * The App's last private key imported, by its sealed form and the TOKEN_KEY that opens it: unsealing and importing an
 * RSA key for every webhook and token costs each request a few milliseconds of CPU.
 */
let imported: { sealed: string; secret: string; key: Promise<CryptoKey> } | undefined;

/** The App's credentials as D1 holds them, or null before it is set up. */
export async function credentials(env: Env): Promise<Credentials | null> {
	const row = await env.DB.prepare("SELECT app_id, private_key, webhook_secret FROM app WHERE id = 1").first<{
		app_id: number;
		private_key: string;
		webhook_secret: string;
	}>();
	if (!row) return null;
	if (imported === undefined || imported.sealed !== row.private_key || imported.secret !== env.TOKEN_KEY)
		imported = { sealed: row.private_key, secret: env.TOKEN_KEY, key: importAppKey(env, row.private_key) };
	const key = await imported.key;
	return { appId: row.app_id, webhookSecret: await unseal(env, "app:webhook_secret", row.webhook_secret), key };
}

async function importAppKey(env: Env, sealed: string): Promise<CryptoKey> {
	const pem = await unseal(env, "app:private_key", sealed);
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
async function jwt(app: Credentials, now: number): Promise<string> {
	const seconds = Math.floor(now / 1000);
	const encode = (value: object) => base64url(utf8.encode(JSON.stringify(value)));
	// Backdated a minute against clock drift; GitHub refuses an expiry more than ten minutes out.
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 9 * 60, iss: app.appId })}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", app.key, utf8.encode(unsigned));
	return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

/** A client acting as the App, for listing and minting tokens for its installations. */
export async function appClient(app: Credentials, now: number): Promise<Api> {
	return new Api(await jwt(app, now));
}

/** A client acting as an installation, minting its token when the cached one is near expiry or forgotten. */
export async function installationClient(env: Env, installationId: number, now: number): Promise<Api> {
	const row = await env.DB.prepare("SELECT token, token_expires_at FROM installations WHERE id = ?")
		.bind(installationId)
		.first<Cached>();
	if (!row) throw new Error(`installation ${installationId} is not stored`);
	if (row.token && row.token_expires_at && row.token_expires_at > now + TOKEN_MARGIN) {
		return new Api(await unseal(env, `installation:${installationId}:token`, row.token), installationId);
	}
	const app = await credentials(env);
	if (!app) throw new Error("no GitHub App");
	return mint(env, app, installationId, now, row);
}

/** An installation's cached token as D1 holds it; `forget` leaves no token and the negated time it forgot one. */
interface Cached {
	token: string | null;
	token_expires_at: number | null;
}

/**
 * Drops the installation's cached token, so its next client mints one. A token reaches the repositories the
 * installation had when it was minted, so listing them after a change needs a new one; a token is otherwise kept until
 * it nears expiry, since GitHub's ETags differ per token and a new one pays again for every conditional read. It
 * records when it forgot, as a negative expiry, so a mint begun before it never caches its older token after it.
 * Given the token GitHub `rejected`, it forgets only that one.
 */
export async function forget(env: Env, installationId: number, rejected?: string): Promise<void> {
	if (rejected !== undefined) {
		// Only the token GitHub refused, so a replacement another caller cached meanwhile is kept.
		const row = await env.DB.prepare("SELECT token FROM installations WHERE id = ?")
			.bind(installationId)
			.first<{ token: string | null }>();
		if (!row?.token || (await unseal(env, `installation:${installationId}:token`, row.token)) !== rejected) return;
		await env.DB.prepare("UPDATE installations SET token = NULL, token_expires_at = ? WHERE id = ? AND token = ?")
			.bind(-Date.now(), installationId, row.token)
			.run();
		return;
	}
	await env.DB.prepare("UPDATE installations SET token = NULL, token_expires_at = ? WHERE id = ?")
		.bind(-Date.now(), installationId)
		.run();
}

/**
 * A client on a new installation token, cached only while D1 still holds `seen`, the token it replaces: a mint begun
 * before a `forget` or another mint leaves theirs, and its own token, which still works, serves only this client.
 */
async function mint(env: Env, app: Credentials, installationId: number, now: number, seen: Cached): Promise<Api> {
	const minted = await (await appClient(app, now)).post<{ token: string; expires_at: string }>(
		`/app/installations/${installationId}/access_tokens`,
	);
	await env.DB.prepare(
		"UPDATE installations SET token = ?, token_expires_at = ? WHERE id = ? AND token IS ? AND token_expires_at IS ?",
	)
		.bind(
			await seal(env, `installation:${installationId}:token`, minted.token),
			Date.parse(minted.expires_at),
			installationId,
			seen.token,
			seen.token_expires_at,
		)
		.run();
	return new Api(minted.token, installationId);
}
