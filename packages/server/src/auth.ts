// Static bearer tokens. The server holds only their SHA-256 digests, so its configuration never holds a usable token,
// and compares a presented token's digest against every configured one in constant time.

import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Who a token was issued to: a person's GitHub login, their GitHub user ID, which their push access is checked by, and
 * the host it lives on.
 */
export interface Sender {
	person: string;
	githubId: number;
	host: string;
}

/** One ingest token's digest and its holder. */
export interface IngestToken {
	digest: Buffer;
	sender: Sender;
}

/** One broker token's digest, its holder, and the repositories it may mint read tokens for. */
export interface BrokerToken extends IngestToken {
	/** Lowercase `owner/repo` names, or null for every repository its holder can push to. */
	repositories: ReadonlySet<string> | null;
}

const DIGEST = /^[0-9a-f]{64}$/;

/** `owner/repo` as GitHub names repositories. */
export const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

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

/** A token's holder, named as `login:githubId@host`. */
function holder(text: string, what: string): Sender {
	const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})):([1-9]\d{0,15})@([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(text);
	if (match === null)
		throw new Error(`${what} is not \`login:githubId@host=<sha256>\` with a GitHub login, its user ID, and host`);
	return { person: match[1]!, githubId: Number(match[2]), host: match[3]! };
}

function distinct<T extends IngestToken>(tokens: T[], what: string): T[] {
	if (new Set(tokens.map((t) => t.digest.toString("hex"))).size !== tokens.length)
		throw new Error(`${what} digest is configured twice`);
	return tokens;
}

/**
 * Parse a comma-separated list of `login:githubId@host=<hex SHA-256>` entries, failing on a malformed or empty list or a
 * repeated digest. A holder may hold two tokens while one replaces the other.
 */
export function ingestTokens(list: string): IngestToken[] {
	const tokens = entries(list).map((entry): IngestToken => {
		const [, named, hex] = /^([^=]*)=(.*)$/.exec(entry) ?? [];
		return { sender: holder(named ?? entry, "an ingest token"), digest: digestOf(hex ?? "", "an ingest token digest") };
	});
	if (tokens.length === 0) throw new Error("no ingest tokens are configured");
	return distinct(tokens, "an ingest token");
}

/**
 * Parse a comma-separated list of `login:githubId@host[;repos=owner/repo,...]=<hex SHA-256>` entries, as strictly as
 * {@link ingestTokens} but allowing none. A digest `ingest` also holds fails, since a telemetry token must never read
 * repositories.
 */
export function brokerTokens(list: string, ingest: IngestToken[]): BrokerToken[] {
	const what = "a broker token";
	// Only an entry's start holds a colon, so a scope's commas split nothing.
	const tokens = list
		.split(/,(?=[^,=;]*:)/)
		.map((entry) => entry.replace(/,\s*$/, "").trim())
		.filter((entry) => entry !== "")
		.map((entry): BrokerToken => {
			const [, named, scope, hex] = /^([^=;]*)(?:;repos=([^=;]*))?=(.*)$/.exec(entry) ?? [];
			if (named === undefined)
				throw new Error(`${what} is not \`login:githubId@host[;repos=owner/repo,...]=<sha256>\``);
			const names = scope?.split(",").map((name) => name.trim().toLowerCase());
			for (const name of names ?? [])
				if (!REPOSITORY_NAME.test(name)) throw new Error(`${what}'s repos name \`${name}\`, which is not owner/repo`);
			return {
				sender: holder(named, what),
				digest: digestOf(hex!, `${what} digest`),
				repositories: names ? new Set(names) : null,
			};
		});
	const shared = new Set(ingest.map((t) => t.digest.toString("hex")));
	if (tokens.some((t) => shared.has(t.digest.toString("hex")))) throw new Error(`${what} is also an ingest token`);
	return distinct(tokens, what);
}

/** Parse a comma-separated list of `login:githubId` GitHub owners into each lowercase login's account ID. */
export function ownerIds(list: string): ReadonlyMap<string, number> {
	const owners = new Map<string, number>();
	for (const entry of entries(list)) {
		const match = /^([a-z0-9](?:[a-z0-9-]{0,38})):([1-9]\d{0,14})$/.exec(entry.toLowerCase());
		if (match === null) throw new Error(`${entry} is not a GitHub owner as \`login:githubId\``);
		if (owners.has(match[1]!)) throw new Error(`${match[1]} is configured twice`);
		owners.set(match[1]!, Number(match[2]));
	}
	return owners;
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
