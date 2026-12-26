// Per-repository read-only GitHub credentials for CLI reads: direct override, local GitHub App key (e.g. moq-bot),
// or a short-lived installation read token brokered by the visibility server (kixel-quest) via github-broker.json.

import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Repository } from "@kixel-ai/quest-core/forge";
import type { CredentialSource } from "@kixel-ai/quest-github/client";
import { clockOffset } from "@kixel-ai/quest-protocol/clock";
import { githubApp } from "@kixel-ai/quest-protocol/github-app";
import {
	GITHUB_READ_TOKEN,
	GITHUB_READ_TOKEN_REJECTED,
	parseGitHubReadToken,
} from "@kixel-ai/quest-protocol/ingest/github-token";
import { digest, readObject, readTarget, type Target, writeObject } from "../sys/user-config";
import { brokerPath, errorDetail } from "../telemetry/tokens";

/** Explicit read-only GitHub token override (for a minted moq-bot token or secondary account). */
export const GITHUB_READ_TOKEN_ENV = "QUEST_GITHUB_READ_TOKEN";
/** Optional GitHub login to report as viewer when {@link GITHUB_READ_TOKEN_ENV} is an App installation token. */
export const GITHUB_VIEWER_ENV = "QUEST_GITHUB_VIEWER";
/** Optional local GitHub App ID paired with {@link GITHUB_APP_KEY_ENV} to mint single-repository read tokens directly. */
export const GITHUB_APP_ID_ENV = "QUEST_GITHUB_APP_ID";
/** Optional path to a PKCS#1 PEM private key paired with {@link GITHUB_APP_ID_ENV}. */
export const GITHUB_APP_KEY_ENV = "QUEST_GITHUB_APP_KEY";

/** Read-only permissions requested when minting a local GitHub App installation token. */
const APP_READ_PERMISSIONS = {
	actions: "read",
	checks: "read",
	contents: "read",
	issues: "read",
	pull_requests: "read",
	statuses: "read",
} as const;

/** Refresh cached installation tokens five minutes before GitHub expires them. */
const REFRESH_MARGIN = 5 * 60_000;
const BROKER_TIMEOUT = 5_000;
const RETRY_BACKOFF = 60_000;
/** How long a repository no App covers is taken to stay so, so a long wait notices one installed meanwhile. */
const MISS_TTL = 5 * 60_000;

/** A resolved read-only GitHub credential, optionally carrying expiry, viewer login, and stable ETag cache identity. */
export interface ReadCredential {
	token: string;
	source: CredentialSource;
	viewer?: string;
	/** When it expires by this host's clock, however far that runs from GitHub's. */
	expiresAt?: string;
	cacheIdentity?: string;
}

interface CachedToken {
	token: string;
	/** As {@link ReadCredential.expiresAt}. */
	expiresAt: string;
	viewer?: string;
}

/**
 * `minted` expiring by this host's clock, which the minting server's runs `offset` milliseconds ahead of, so a later
 * process can tell from the disk alone.
 */
const onHostClock = <Minted extends { expiresAt: string }>(minted: Minted, offset: number): Minted => ({
	...minted,
	expiresAt: new Date(Date.parse(minted.expiresAt) - offset).toISOString(),
});

/** A token this process holds and whether it was read from disk, or when to ask again after a miss or a failure. */
type MemoryEntry = (CachedToken & { from: "cached" | "fresh" }) | { retryAt: number };

/** Resolves repositories' read credentials, and drops one GitHub rejected. */
export interface ReadTokens {
	/** The credential that reads `repository`, or null when only the personal token does. */
	resolve(repository: Repository): Promise<ReadCredential | null>;
	/** Evict `rejected`, which GitHub answered with 401, from memory and disk, so it is never resolved again. */
	invalidate(repository: Repository, rejected: string): void;
}

/** Parse `QUEST_GITHUB_READ_TOKEN` as comma-separated `owner/repo=token` entries and/or an unscoped token. */
function parseDirectReadToken(raw: string, repoKey: string): string | null {
	let unscoped: string | null = null;
	for (const part of raw.split(",")) {
		const entry = part.trim();
		if (!entry) continue;
		const scoped = /^([\w.-]+\/[\w.-]+)=(.+)$/.exec(entry);
		if (scoped) {
			if (scoped[1].toLowerCase() === repoKey) return scoped[2].trim() || null;
			continue;
		}
		unscoped ??= entry;
	}
	return unscoped;
}

/** Where cached per-repository read tokens live: `$XDG_CACHE_HOME/quest/github-read-tokens`. */
export function readTokenCacheDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "github-read-tokens");
}

function readCached(path: string, now: number): CachedToken | null {
	try {
		const raw = readObject(path);
		if (typeof raw.token !== "string" || !raw.token || typeof raw.expiresAt !== "string") return null;
		const expires = Date.parse(raw.expiresAt);
		if (!Number.isFinite(expires) || expires <= now + REFRESH_MARGIN) return null;
		const viewer = typeof raw.viewer === "string" && raw.viewer ? raw.viewer : undefined;
		return { token: raw.token, expiresAt: raw.expiresAt, ...(viewer ? { viewer } : {}) };
	} catch {
		return null;
	}
}

function writeCached(path: string, entry: CachedToken): void {
	try {
		writeObject(path, entry);
	} catch {
		// Cache writes are best-effort; a read-only cache directory still uses the minted token in memory.
	}
}

/**
 * Resolve a read-only GitHub token for a repository in priority order:
 * 1. `QUEST_GITHUB_READ_TOKEN` (direct override)
 * 2. `QUEST_GITHUB_APP_ID` + `QUEST_GITHUB_APP_KEY` (local App key, e.g. moq-bot)
 * 3. `kixel.quest` broker (`GET /ingest/github-token?repository=<owner>/<repo>` using `github-broker.json`)
 *
 * `resolve` returns `null` when no App/override token covers the repository so the caller uses its personal GitHub token.
 */
export function readTokenResolver(options: {
	env?: NodeJS.ProcessEnv;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	warn: (message: string) => void;
}): ReadTokens {
	const env = options.env ?? process.env;
	const fetchFn = options.fetch ?? globalThis.fetch;
	const now = options.now ?? Date.now;
	const { warn } = options;

	const localMemory = new Map<string, MemoryEntry>();
	const brokerMemory = new Map<string, MemoryEntry>();
	/** The last token GitHub rejected for each repository, which a cache or the broker may still hold. */
	const rejections = new Map<string, string>();
	/** Resolutions under way, which concurrent reads share so they mint once. */
	const pending = new Map<string, Promise<ReadCredential | null>>();
	let appClient: Promise<Awaited<ReturnType<typeof githubApp>>> | undefined;
	let warned = false;
	const warnOnce = (message: string) => {
		if (warned) return;
		warned = true;
		warn(message);
	};

	/** The usable token in memory or on disk, "skip" while a miss or failure stands, or "miss" to ask for one. */
	const recall = (store: Map<string, MemoryEntry>, repoKey: string, path: string) => {
		const hit = store.get(repoKey);
		if (hit !== undefined) {
			if ("retryAt" in hit) {
				if (now() < hit.retryAt) return "skip";
			} else if (Date.parse(hit.expiresAt) > now() + REFRESH_MARGIN) return hit;
			store.delete(repoKey);
		}
		const cached = readCached(path, now());
		if (cached === null || cached.token === rejections.get(repoKey)) return "miss";
		const entry = { ...cached, from: "cached" as const };
		store.set(repoKey, entry);
		return entry;
	};
	const appIdentity = (id: number, repoKey: string) => `app\0${id}\0${repoKey}`;
	const brokerIdentity = (target: Target, repoKey: string) =>
		`broker\0${target.url}\0${digest(target.token)}\0${repoKey}`;
	const cacheDir = readTokenCacheDirectory(env);
	const pathOf = (cacheIdentity: string) => join(cacheDir, `${digest(cacheIdentity)}.json`);

	const loadLocalApp = () => {
		const idText = env[GITHUB_APP_ID_ENV]?.trim() ?? "";
		const keyPath = env[GITHUB_APP_KEY_ENV]?.trim() ?? "";
		if (!idText && !keyPath) return null;
		if (!idText || !keyPath) throw new Error(`set both ${GITHUB_APP_ID_ENV} and ${GITHUB_APP_KEY_ENV}, or neither`);
		const id = Number(idText);
		if (!Number.isSafeInteger(id) || id < 1) throw new Error(`${GITHUB_APP_ID_ENV} must be a positive integer`);
		const pem = readFileSync(keyPath, "utf8");
		appClient ??= githubApp({ id, pem, userAgent: "quest", fetch: fetchFn, now });
		return { id, client: appClient };
	};

	async function mintLocalApp(repository: Repository, repoKey: string): Promise<ReadCredential | null> {
		const local = loadLocalApp();
		if (local === null) return null;
		const cacheIdentity = appIdentity(local.id, repoKey);
		const cachePath = pathOf(cacheIdentity);
		const credential = ({ from, token, viewer, expiresAt }: CachedToken & { from: "cached" | "fresh" }) =>
			({ token, source: `local_app_${from}`, viewer, expiresAt, cacheIdentity }) as const;
		const known = recall(localMemory, repoKey, cachePath);
		if (known === "skip") return null;
		if (known !== "miss") return credential(known);
		// Keep key import outside the network catch so a corrupt PEM still surfaces as misconfiguration.
		const app = await local.client;
		try {
			const lookup = await app.request(
				`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/installation`,
				await app.jwt(),
			);
			if (lookup.status === 404) {
				await lookup.body?.cancel();
				localMemory.set(repoKey, { retryAt: now() + MISS_TTL });
				return null;
			}
			if (!lookup.ok) {
				const why = await errorDetail(lookup);
				warnOnce(
					`could not look up GitHub App installation for ${repository.owner}/${repository.repo} (HTTP ${lookup.status}${why}); falling back`,
				);
				localMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			const installation = Number(((await lookup.json()) as { id?: unknown }).id);
			if (!Number.isSafeInteger(installation) || installation < 1) {
				warnOnce("GitHub App installation lookup returned an invalid installation ID; falling back");
				localMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			const minted = await app.mint(installation, {
				repositoryNames: [repository.repo],
				permissions: APP_READ_PERMISSIONS,
			});
			const viewer = env[GITHUB_VIEWER_ENV]?.trim() || undefined;
			const entry: CachedToken = { ...onHostClock(minted, app.clockOffset()), ...(viewer ? { viewer } : {}) };
			writeCached(cachePath, entry);
			const fresh = { ...entry, from: "fresh" as const };
			localMemory.set(repoKey, fresh);
			return credential(fresh);
		} catch (error) {
			warnOnce(
				`could not mint local GitHub App read token (${error instanceof Error ? error.message : String(error)}); falling back`,
			);
			localMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
			return null;
		}
	}

	async function fetchBroker(repository: Repository, repoKey: string): Promise<ReadCredential | null> {
		let target: Target | null;
		try {
			target = readTarget(brokerPath(env));
		} catch (error) {
			warnOnce(
				`could not read the GitHub broker config (${error instanceof Error ? error.message : String(error)}); using personal GitHub token`,
			);
			return null;
		}
		if (target === null) return null;
		const cacheIdentity = brokerIdentity(target, repoKey);
		const cachePath = pathOf(cacheIdentity);
		const credential = ({ from, token, viewer, expiresAt }: CachedToken & { from: "cached" | "fresh" }) =>
			({ token, source: `broker_app_${from}`, viewer, expiresAt, cacheIdentity }) as const;
		const known = recall(brokerMemory, repoKey, cachePath);
		if (known === "skip") return null;
		if (known !== "miss") return credential(known);
		const params = new URLSearchParams({ repository: `${repository.owner}/${repository.repo}` });
		const rejected = rejections.get(repoKey);
		if (rejected !== undefined)
			params.set(GITHUB_READ_TOKEN_REJECTED, createHash("sha256").update(rejected).digest("hex"));
		const endpoint = `${target.url}${GITHUB_READ_TOKEN}?${params}`;
		try {
			const response = await fetchFn(endpoint, {
				method: "GET",
				headers: { authorization: `Bearer ${target.token}` },
				redirect: "error",
				signal: AbortSignal.timeout(BROKER_TIMEOUT),
			});
			if (response.status === 404) {
				await response.body?.cancel();
				brokerMemory.set(repoKey, { retryAt: now() + MISS_TTL });
				return null;
			}
			if (!response.ok) {
				const why = await errorDetail(response);
				warnOnce(
					`could not read GitHub App token from ${target.url} (HTTP ${response.status}${why}); using personal GitHub token`,
				);
				brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			const offset = clockOffset(response, now()) ?? 0;
			const minted = onHostClock(parseGitHubReadToken(await response.json()), offset);
			if (Date.parse(minted.expiresAt) <= now()) {
				warnOnce(`${target.url} returned an expired GitHub App read token; using personal GitHub token`);
				brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			// A server that keeps its own cache may not yet know that GitHub revoked the token.
			if (minted.token === rejections.get(repoKey)) {
				warnOnce(`${target.url} returned the read token GitHub rejected with 401; using personal GitHub token`);
				brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			writeCached(cachePath, minted);
			const fresh = { ...minted, from: "fresh" as const };
			brokerMemory.set(repoKey, fresh);
			return credential(fresh);
		} catch (error) {
			warnOnce(
				`could not reach ${target.url} for GitHub App read token (${error instanceof Error ? error.message : String(error)}); using personal GitHub token`,
			);
			brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
			return null;
		}
	}

	const keyOf = ({ owner, repo }: Repository) => `${owner}/${repo}`.toLowerCase();
	return {
		async resolve(repository) {
			const repoKey = keyOf(repository);
			const direct = env[GITHUB_READ_TOKEN_ENV]?.trim() ?? "";
			if (direct) {
				const token = parseDirectReadToken(direct, repoKey);
				if (token !== null)
					return { token, source: "direct_read_token", viewer: env[GITHUB_VIEWER_ENV]?.trim() || undefined };
			}
			const underway = pending.get(repoKey);
			if (underway) return underway;
			const resolving = (async () =>
				(await mintLocalApp(repository, repoKey)) ?? (await fetchBroker(repository, repoKey)))();
			pending.set(repoKey, resolving);
			try {
				return await resolving;
			} finally {
				if (pending.get(repoKey) === resolving) pending.delete(repoKey);
			}
		},
		invalidate(repository, rejected) {
			const repoKey = keyOf(repository);
			// Concurrent reads report the same token; only the first may drop what is under way or resolved since.
			if (rejections.get(repoKey) === rejected) return;
			rejections.set(repoKey, rejected);
			pending.delete(repoKey);
			const id = Number(env[GITHUB_APP_ID_ENV]?.trim());
			let target: Target | null = null;
			try {
				target = readTarget(brokerPath(env));
			} catch {
				// `resolve` warns about an unreadable broker config.
			}
			for (const [store, identity] of [
				[localMemory, appIdentity(id, repoKey)],
				[brokerMemory, target && brokerIdentity(target, repoKey)],
			] as const) {
				const held = store.get(repoKey);
				if (held && "token" in held && held.token === rejected) store.delete(repoKey);
				// Another process may have replaced the entry already.
				if (identity === null || readCached(pathOf(identity), now())?.token !== rejected) continue;
				try {
					rmSync(pathOf(identity), { force: true });
				} catch {
					// A read-only cache keeps the entry, which `recall` skips in this process.
				}
			}
		},
	};
}
