import { env } from "cloudflare:test";
import { fromBase64 } from "@kixel-ai/quest-protocol/crypto";
import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import { narChecksum, parseNarInfo, signNarInfo, storedSignatures } from "../src/narinfo";

const alphabet = "0123456789abcdfghijklmnpqrsvwxyz";
const digest = fc.uint8Array({ minLength: 32, maxLength: 32 });

// Independent of the Worker's bytewise decoder, treat the digest as a little-endian integer.
function nix32(bytes: Uint8Array): string {
	let value = bytes.reduceRight((n, byte) => n * 256n + BigInt(byte), 0n);
	let result = "";
	for (let i = 0; i < bytes.length * 8; i += 5) {
		result = alphabet[Number(value % 32n)] + result;
		value /= 32n;
	}
	return result;
}

test("NAR checksums round-trip arbitrary SHA-256 bytes", () => {
	fc.assert(
		fc.property(digest, (bytes) => {
			expect(fromBase64(narChecksum(`nar/${nix32(bytes)}.nar.xz`))).toEqual(bytes);
		}),
	);
});

const hash = "0".repeat(52);
const path = `/nix/store/${"1".repeat(32)}-hello`;
const info = `StorePath: ${path}
URL: nar/${hash}.nar.xz
Compression: xz
FileHash: sha256:${hash}
FileSize: 123
NarHash: sha256:${hash}
NarSize: 456
`;

test("signing canonicalizes references and keeps signatures only for the same fingerprint", async () => {
	const key = env.NIX_SIGNING_KEY_PUBLIC;
	const publicKey = await crypto.subtle.importKey("raw", fromBase64(key.split(":")[1]!).slice(32), "Ed25519", false, [
		"verify",
	]);
	await fc.assert(
		fc.asyncProperty(digest, fc.array(fc.nat()), async (bytes, ids) => {
			const ref = (id: number) => `${"2".repeat(32)}-lib-${id}`;
			const refs = ids.map(ref);
			const text =
				info.replace(`NarHash: sha256:${hash}`, `NarHash: sha256:${nix32(bytes)}`) +
				`References: ${[...refs, ...refs].join(" ")}\nCA: fixed:r:sha256:${nix32(bytes)}\n`;
			const parsed = parseNarInfo(text);
			const signed = await signNarInfo(parsed, key, ["old:signature", "old:signature", "nix.test-1:obsolete"]);
			expect(parseNarInfo(signed)).toEqual(parsed);
			const canonical = [...new Set(refs)]
				.sort()
				.map((name) => `/nix/store/${name}`)
				.join(",");
			const message = new TextEncoder().encode(`1;${path};sha256:${nix32(bytes)};456;${canonical}`);
			const sig = /^Sig: nix.test-1:(.+)$/m.exec(signed)![1]!;
			expect(await crypto.subtle.verify("Ed25519", publicKey, fromBase64(sig), message)).toBe(true);
			expect(storedSignatures(signed, parsed)).toEqual(["old:signature", `nix.test-1:${sig}`]);
			expect(storedSignatures(text, parsed)).toEqual([]);
			expect(storedSignatures(signed, { ...parsed, storePath: `${path}-other` })).toBeNull();
			expect(storedSignatures(signed, { ...parsed, references: [...parsed.references, ref(-1)] })).toBeNull();
		}),
	);
});

test("CA accepts Nix content addresses and rejects broken, empty and injected fields", () => {
	for (const ca of [
		`text:sha256:${hash}`,
		`fixed:sha256:${hash}`,
		`fixed:r:sha512:${"3".repeat(103)}`,
		`fixed:git:sha1:${"1".repeat(32)}`,
	]) {
		expect(parseNarInfo(`${info}CA: ${ca}\n`).ca).toBe(ca);
	}
	for (const ca of [
		"",
		" ",
		" garbage",
		` fixed:sha256:${hash}0`,
		` text:sha1:${"1".repeat(32)}`,
		` fixed:git:sha512:${"1".repeat(103)}`,
		` text:sha256:2${hash.slice(1)}`,
		` fixed:r:sha256:${hash}\rSig: injected`,
		` fixed:sha256:${hash}\r`,
	]) {
		expect(() => parseNarInfo(`${info}CA:${ca}\n`)).toThrow();
	}
});

test("a failed signing key import doesn't poison later pushes", async () => {
	const key = env.NIX_SIGNING_KEY_PUBLIC.replace("nix.test-1:", "retry:");
	const parsed = parseNarInfo(info);
	const importer = vi.spyOn(crypto.subtle, "importKey").mockRejectedValueOnce(new Error("import failed"));
	try {
		await expect(signNarInfo(parsed, key)).rejects.toThrow("import failed");
		expect(await signNarInfo(parsed, key)).toContain("Sig: retry:");
	} finally {
		importer.mockRestore();
	}
});
