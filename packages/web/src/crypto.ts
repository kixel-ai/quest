const utf8 = new TextEncoder();

/** Encodes bytes as base64, a chunk at a time, since spreading a megabyte into one call passes its arguments' bound. */
export function toBase64(bytes: Uint8Array): string {
	let text = "";
	for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(text);
}

/** Decodes base64, ignoring the line breaks PEM and GitHub's blob contents wrap it with. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(text.replace(/\s/g, "")), (c) => c.charCodeAt(0));
}

/** Encodes bytes as unpadded base64url. */
export function base64url(bytes: Uint8Array): string {
	return toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** A random 256-bit value, URL-safe. */
export function randomToken(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The SHA-256 of a value, base64url, for storing a cookie or a PKCE challenge without the value itself. */
export async function sha256(text: string): Promise<string> {
	return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
}

/** The last TOKEN_KEY imported, kept for the isolate's later seals and unseals instead of importing it for each. */
let imported: { secret: string; key: Promise<CryptoKey> } | undefined;

function tokenKey(env: Env): Promise<CryptoKey> {
	if (imported === undefined || imported.secret !== env.TOKEN_KEY)
		imported = { secret: env.TOKEN_KEY, key: importTokenKey(env.TOKEN_KEY) };
	return imported.key;
}

async function importTokenKey(secret: string): Promise<CryptoKey> {
	if (!secret) throw new Error("TOKEN_KEY is not set: put 32 random bytes, base64, in the Worker secret");
	const raw = fromBase64(secret);
	if (raw.length !== 32) throw new Error(`TOKEN_KEY must be 32 bytes, got ${raw.length}`);
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * Encrypts a secret for D1 with the TOKEN_KEY Worker secret.
 * The label is bound into the ciphertext, so a value moved to another row or column fails to open.
 */
export async function seal(env: Env, label: string, secret: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: utf8.encode(label) },
		await tokenKey(env),
		utf8.encode(secret),
	);
	return `${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

/** Decrypts a value from seal under the same label. */
export async function unseal(env: Env, label: string, sealed: string): Promise<string> {
	const [iv, data] = sealed.split(".");
	if (!iv || !data) throw new Error(`malformed sealed value for ${label}`);
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: fromBase64(iv), additionalData: utf8.encode(label) },
		await tokenKey(env),
		fromBase64(data),
	);
	return new TextDecoder().decode(plain);
}
