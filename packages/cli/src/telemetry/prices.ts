// The price catalog for `token-max --prices-file`, fetched from the ingest server and cached for when it is unreachable.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";
import { saveText } from "../sys/state-io";
import { digest, type Target } from "../sys/user-config";
import { Answered, ingestGet } from "./tokens";

/** The catalog on disk. */
export interface PriceCatalog {
	path: string;
	/** The SHA-256 of its bytes, which the server's `ETag` quotes, so it changes with any rate. */
	digest: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function cachedDigest(path: string): string | null {
	try {
		return sha256(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** Whether a failed request may pass by itself: no answer, a server error, or a rate limit. */
const transient = (error: unknown) => !(error instanceof Answered) || error.status >= 500 || error.status === 429;

/**
 * The catalog `target` serves now, under `$XDG_CACHE_HOME/quest/prices`, downloaded only when its bytes changed. During
 * an outage the cached copy stands in, which `warn` is told; without one, or when the server refuses the request, this
 * throws.
 */
export async function fetchPrices(
	{ env, fetch }: { env: NodeJS.ProcessEnv; fetch: typeof globalThis.fetch },
	target: Target,
	warn: (line: string) => void,
): Promise<PriceCatalog> {
	const dir = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "prices");
	// One file a server, so another's catalog never stands in for this one's.
	const path = join(dir, `${digest(target.url)}.json`);
	const held = cachedDigest(path);
	let etag: string | null;
	let text: string;
	try {
		const response = await ingestGet(target, INGEST_PRICES, fetch, {
			headers: held === null ? {} : { "if-none-match": `"${held}"` },
		});
		if (response.status === 304 && held !== null) return { path, digest: held };
		etag = response.headers.get("etag");
		text = await response.text();
	} catch (error) {
		if (held === null || !transient(error)) throw error;
		warn(`pricing with the cached catalog: ${error instanceof Error ? error.message : String(error)}`);
		return { path, digest: held };
	}
	const fetched = sha256(text);
	// A proxy's page or a cut-off body would otherwise price every session until the catalog next changes. A proxy that
	// compresses a response weakens its tag.
	if (etag?.replace(/^W\//, "") !== `"${fetched}"`)
		throw new Error(`${target.url + INGEST_PRICES} answered a catalog that does not match its ETag ${etag}`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	saveText(path, text);
	return { path, digest: fetched };
}
