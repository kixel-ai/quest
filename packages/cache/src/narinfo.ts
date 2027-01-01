// Nix's binary cache metadata: parsing the narinfo a push sends and signing it as Nix checks.

import { base64url, fromBase64, toBase64 } from "@kixel-ai/quest-protocol/crypto";

// Nix's base-32 alphabet, and the characters of a store path's name.
const NIX32 = "[0-9a-df-np-sv-z]";
const NAME = "[A-Za-z0-9+._?=-]+";
// A SHA-256 in Nix's base 32: 52 digits carry 260 bits, so the first holds only the hash's top bit.
const SHA256 = `[01]${NIX32}{51}`;
/** A narinfo's key in a bucket: `<store path hash>.narinfo`. */
export const NARINFO = new RegExp(`^(${NIX32}{32})\\.narinfo$`);
/** A NAR's key in a bucket: `nar/<filehash>.nar.<ext>`. */
export const NAR = new RegExp(`^nar/(${SHA256})\\.nar(\\.(?:xz|zst|bz2|br|lz4|lzip))?$`);
const STORE_PATH = new RegExp(`^/nix/store/(${NIX32}{32})-${NAME}$`);
const BASENAME = new RegExp(`^${NIX32}{32}-${NAME}$`);
const HASH = new RegExp(`^sha256:(${SHA256})$`);
// Nix's ContentAddress::render uses Nix32. StoreDirConfig restricts text to SHA-256 and Git to SHA-1 or SHA-256.
const GIT_HASH = `(?:sha1:${NIX32}{32}|sha256:${SHA256})`;
const FIXED_HASH = `(?:${GIT_HASH}|md5:[0-7]${NIX32}{25}|blake3:${SHA256}|sha512:[0-3]${NIX32}{102})`;
const CA = new RegExp(`^(?:text:sha256:${SHA256}|fixed:git:${GIT_HASH}|fixed:(?:r:)?${FIXED_HASH})$`);

/** Nix's base-32 digits, in order. */
const DIGITS = "0123456789abcdfghijklmnpqrsvwxyz";

/** The SHA-256 a NAR's key names, base64 as S3's `x-amz-checksum-sha256` takes it, so R2 refuses any other bytes. */
export function narChecksum(key: string): string {
	const text = NAR.exec(key)?.[1];
	if (text === undefined) throw new Error(`not a NAR key: ${key}`);
	// Nix writes the hash's 5-bit groups from the last one first, each group's bits little-endian across bytes.
	const bytes = new Uint8Array(32);
	for (let n = 0; n < text.length; n++) {
		const digit = DIGITS.indexOf(text[text.length - 1 - n] ?? "");
		const bit = n * 5;
		const i = bit >> 3;
		const j = bit & 7;
		bytes[i] = (bytes[i] ?? 0) | ((digit << j) & 0xff);
		if (i + 1 < bytes.length) bytes[i + 1] = (bytes[i + 1] ?? 0) | (digit >> (8 - j));
	}
	return toBase64(bytes);
}

/** The file extension each `Compression` names its NAR with, as Nix's binary cache store does: none for gzip. */
const EXTENSION: Record<string, string> = {
	none: "",
	xz: ".xz",
	zstd: ".zst",
	bzip2: ".bz2",
	br: ".br",
	gzip: "",
	lzip: ".lzip",
	lz4: ".lz4",
};

/** A narinfo as a push sends it, once checked. */
export interface NarInfo {
	storePath: string;
	/** The store path's hash part, which names its `.narinfo`. */
	hash: string;
	url: string;
	compression: string;
	fileHash: string;
	fileSize: number;
	narHash: string;
	narSize: number;
	/** Basenames, sorted and unique, the set Nix's fingerprint covers in any order a narinfo lists them. */
	references: string[];
	deriver: string | null;
	ca: string | null;
}

const FIELDS = new Set([
	"StorePath",
	"URL",
	"Compression",
	"FileHash",
	"FileSize",
	"NarHash",
	"NarSize",
	"References",
	"Deriver",
	"Sig",
	"CA",
]);

/** A `References` value as Nix's fingerprint orders it: sorted, without repeats. */
const referenceSet = (value: string) => [...new Set(value.split(" ").filter((ref) => ref !== ""))].sort();

/** Parses a narinfo `nix copy` wrote, its signatures dropped, or throws why it is not one this cache serves. */
export function parseNarInfo(text: string): NarInfo {
	if (text.includes("\r")) throw new Error("unexpected carriage return in narinfo");
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (line === "") continue;
		const colon = line.indexOf(": ");
		const name = colon < 0 ? line.replace(/:$/, "") : line.slice(0, colon);
		const value = colon < 0 ? "" : line.slice(colon + 2);
		if (!FIELDS.has(name)) throw new Error(`unknown narinfo field ${JSON.stringify(name)}`);
		if (name === "Sig") continue;
		if (fields.has(name)) throw new Error(`narinfo repeats ${name}`);
		fields.set(name, value);
	}
	const need = (name: string) => {
		const value = fields.get(name);
		if (value === undefined) throw new Error(`narinfo lacks ${name}`);
		return value;
	};
	const size = (name: string) => {
		const value = need(name);
		if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`bad ${name}`);
		return Number(value);
	};
	const storePath = need("StorePath");
	const hash = STORE_PATH.exec(storePath)?.[1];
	if (hash === undefined) throw new Error(`bad StorePath ${JSON.stringify(storePath)}`);
	const compression = need("Compression");
	const extension = EXTENSION[compression];
	if (extension === undefined) throw new Error(`unknown Compression ${JSON.stringify(compression)}`);
	const fileHash = need("FileHash");
	const narHash = need("NarHash");
	const file = HASH.exec(fileHash)?.[1];
	if (file === undefined || !HASH.test(narHash))
		throw new Error("FileHash and NarHash must be sha256 in Nix's base 32");
	const url = need("URL");
	if (url !== `nar/${file}.nar${extension}`) throw new Error(`URL ${JSON.stringify(url)} does not name FileHash`);
	const references = referenceSet(fields.get("References") ?? "");
	const deriver = fields.get("Deriver") ?? null;
	const ca = fields.get("CA") ?? null;
	if (ca !== null && !CA.test(ca)) throw new Error("bad CA");
	if (!references.every((ref) => BASENAME.test(ref)) || (deriver !== null && !BASENAME.test(deriver))) {
		throw new Error("bad References or Deriver");
	}
	return {
		storePath,
		hash,
		url,
		compression,
		fileHash,
		fileSize: size("FileSize"),
		narHash,
		narSize: size("NarSize"),
		references,
		deriver,
		ca,
	};
}

/** A Nix secret key (`name:base64 of the seed and public key`) imported for signing, kept per secret. */
const signers = new Map<string, Promise<{ name: string; key: CryptoKey }>>();

function signer(secret: string): Promise<{ name: string; key: CryptoKey }> {
	let found = signers.get(secret);
	if (found === undefined) {
		const colon = secret.indexOf(":");
		const bytes = fromBase64(secret.slice(colon + 1));
		if (colon <= 0 || bytes.length !== 64) throw new Error("a Nix signing key is `name:<base64 of 64 bytes>`");
		const jwk = {
			kty: "OKP",
			crv: "Ed25519",
			d: base64url(bytes.subarray(0, 32)),
			x: base64url(bytes.subarray(32)),
		};
		found = crypto.subtle
			.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"])
			.then((key) => ({ name: secret.slice(0, colon), key }));
		signers.set(secret, found);
		found.catch(() => signers.delete(secret));
	}
	return found;
}

/** Nix's fingerprint of `info`'s path, which every signature of it covers. */
export const fingerprint = (info: NarInfo) =>
	`1;${info.storePath};${info.narHash};${info.narSize};${info.references.map((ref) => `/nix/store/${ref}`).join(",")}`;

/**
 * The `Sig` values of `stored`, a narinfo this cache already serves, when it signs the same fingerprint as `info`:
 * the signatures still valid for it, such as `nix.moq.dev-1`'s on a path copied from moq's cache. Null on conflict.
 */
export function storedSignatures(stored: string, info: NarInfo): string[] | null {
	let previous: NarInfo;
	try {
		previous = parseNarInfo(stored);
	} catch {
		// Unreadable metadata cannot establish a match. Report the path as a conflict so the caller can drop it.
		return null;
	}
	if (fingerprint(previous) !== fingerprint(info)) return null;
	return [...stored.matchAll(/^Sig: (.+)$/gm)].map((match) => match[1] ?? "");
}

/**
 * `info` as Nix writes it, with a signature by `secret` over Nix's fingerprint of the path, after the other keys'
 * signatures in `kept`, which must sign the same fingerprint.
 */
export async function signNarInfo(info: NarInfo, secret: string, kept: string[] = []): Promise<string> {
	const { name, key } = await signer(secret);
	const sig = toBase64(
		new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(fingerprint(info)))),
	);
	const others = [...new Set(kept.filter((value) => !value.startsWith(`${name}:`)))];
	return [
		`StorePath: ${info.storePath}`,
		`URL: ${info.url}`,
		`Compression: ${info.compression}`,
		`FileHash: ${info.fileHash}`,
		`FileSize: ${info.fileSize}`,
		`NarHash: ${info.narHash}`,
		`NarSize: ${info.narSize}`,
		`References: ${info.references.join(" ")}`,
		...(info.deriver === null ? [] : [`Deriver: ${info.deriver}`]),
		...others.map((value) => `Sig: ${value}`),
		`Sig: ${name}:${sig}`,
		...(info.ca === null ? [] : [`CA: ${info.ca}`]),
		"",
	].join("\n");
}
