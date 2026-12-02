// Static bearer tokens. The server holds only their SHA-256 digests, so its configuration never holds a usable token,
// and compares a presented token's digest against every configured one in constant time.

import { createHash, timingSafeEqual } from "node:crypto";

/** Who an ingest token was issued to: a person's GitHub login and the host it lives on. */
export interface Sender {
	person: string;
	host: string;
}

/** One ingest token's digest and its holder. */
export interface IngestToken {
	digest: Buffer;
	sender: Sender;
}

const DIGEST = /^[0-9a-f]{64}$/;

const digestOf = (hex: string, what: string): Buffer => {
	if (!DIGEST.test(hex)) throw new Error(`${what} is not 64 lowercase hex characters`);
	return Buffer.from(hex, "hex");
};

const entries = (list: string): string[] =>
	list
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");

/** Parse a comma-separated list of hex SHA-256 digests, failing on a malformed or empty list. */
export function tokenDigests(list: string): Buffer[] {
	const digests = entries(list).map((hex) => digestOf(hex, "a query token digest"));
	if (digests.length === 0) throw new Error("no query token digests are configured");
	return digests;
}

/**
 * Parse a comma-separated list of `person@host=<hex SHA-256>` entries, failing on a malformed or empty list or a
 * repeated holder or digest.
 */
export function ingestTokens(list: string): IngestToken[] {
	const tokens = entries(list).map((entry): IngestToken => {
		const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))@([A-Za-z0-9][A-Za-z0-9._-]{0,99})=(.*)$/.exec(entry);
		if (match === null)
			throw new Error("an ingest token is not `person@host=<sha256>` with a GitHub login and host");
		return {
			sender: { person: match[1]!, host: match[2]! },
			digest: digestOf(match[3]!, "an ingest token digest"),
		};
	});
	if (tokens.length === 0) throw new Error("no ingest tokens are configured");
	const holders = new Set(tokens.map((t) => `${t.sender.person}@${t.sender.host}`));
	if (holders.size !== tokens.length) throw new Error("an ingest token's holder is configured twice");
	if (new Set(tokens.map((t) => t.digest.toString("hex"))).size !== tokens.length)
		throw new Error("an ingest token digest is configured twice");
	return tokens;
}

/** The bearer token `header` carries, or null for none. */
export function bearer(header: string | null): string | null {
	return header === null ? null : (/^Bearer (\S+)$/.exec(header)?.[1] ?? null);
}

/**
 * The index of the digest in `digests` that `token` hashes to, or -1. Every digest is compared, so the time taken
 * never says which one matched.
 */
export function match(token: string, digests: Buffer[]): number {
	const digest = createHash("sha256").update(token).digest();
	return digests.reduce((found, candidate, i) => (timingSafeEqual(digest, candidate) ? i : found), -1);
}
