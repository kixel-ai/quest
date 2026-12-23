// A Bun macro, run while bundling, so a build carries the catalog itself and reads no checkout path.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

/** `packages/cli/assets/prices/models.json`, gzipped as base64, with the digest of its text. */
export function packCatalog(): { digest: string; gzip: string } {
	const text = readFileSync(new URL("../../assets/prices/models.json", import.meta.url));
	return {
		digest: createHash("sha256").update(text).digest("hex"),
		gzip: gzipSync(text, { level: 9 }).toString("base64"),
	};
}
