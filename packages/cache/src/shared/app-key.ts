import { base64url, fromBase64 } from "./crypto";

const utf8 = new TextEncoder();

/** Imports the RSA private key GitHub hands out for an App. */
export function appKey(pem: string): Promise<CryptoKey> {
	return crypto.subtle.importKey("pkcs8", pkcs8(pkcs1(pem)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
		"sign",
	]);
}

/** The DER inside the PKCS#1 PEM GitHub hands out for an App's private key. */
function pkcs1(pem: string): Uint8Array {
	const match = /^-----BEGIN RSA PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END RSA PRIVATE KEY-----\s*$/.exec(
		pem,
	);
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
export async function appJwt(appId: number, key: CryptoKey, now: number): Promise<string> {
	const seconds = Math.floor(now / 1000);
	const encode = (value: object) => base64url(utf8.encode(JSON.stringify(value)));
	// Backdated a minute against clock drift; GitHub refuses an expiry more than ten minutes out.
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 9 * 60, iss: appId })}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8.encode(unsigned));
	return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}
