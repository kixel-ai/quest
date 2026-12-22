// Static bearer tokens. The server holds only their SHA-256 digests, so its configuration never holds a usable token,
// and compares a presented token's digest against every configured one in constant time.

import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Who an ingest token was issued to: a person's GitHub login, their GitHub user ID, which names them in every row the
 * Worker's posts also reach, and the host it lives on.
 */
export interface Sender {
	person: string;
	/** Null only for a Worker post replayed from before it recorded its sender. */
	githubId: number | null;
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

/** Parse the land daemons trusted to report queue snapshots and confirm landings. */
export function queueSenders(list: string): ReadonlySet<string> {
	const senders = new Set(entries(list));
	for (const sender of senders)
		if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}@[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(sender))
			throw new Error("QUEST_QUEUE_SENDER expects comma-separated person@host entries");
	return senders;
}

/** Parse a comma-separated list of hex SHA-256 digests for one setting. */
export function tokenDigests(list: string, setting = "QUEST_QUERY_TOKEN_SHA256"): Buffer[] {
	const digests = entries(list).map((hex) => digestOf(hex, setting));
	if (digests.length === 0) throw new Error(`no digests are configured in ${setting}`);
	return digests;
}

/**
 * Parse a comma-separated list of `login:githubId@host=<hex SHA-256>` entries, failing on a malformed or empty list or a
 * repeated digest. A holder may hold two tokens while one replaces the other.
 */
export function ingestTokens(list: string): IngestToken[] {
	const tokens = entries(list).map((entry): IngestToken => {
		const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})):([1-9]\d{0,15})@([A-Za-z0-9][A-Za-z0-9._-]{0,99})=(.*)$/.exec(
			entry,
		);
		if (match === null)
			throw new Error(
				"an ingest token is not `login:githubId@host=<sha256>` with a GitHub login, its user ID, and host",
			);
		return {
			sender: { person: match[1]!, githubId: Number(match[2]), host: match[3]! },
			digest: digestOf(match[4]!, "an ingest token digest"),
		};
	});
	if (tokens.length === 0) throw new Error("no ingest tokens are configured");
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
