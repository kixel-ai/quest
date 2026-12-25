// Per-repository read-only GitHub credentials for CLI reads: direct override, local GitHub App key (e.g. moq-bot),
// or a short-lived installation read token brokered by the visibility server (kixel-quest) via ingest.json.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GITHUB_READ_TOKEN, parseGitHubReadToken, type Repository } from "@kixel-ai/quest-core";
import { githubApp } from "@kixel-ai/quest-protocol/github-app";
import { digest, readObject, writeObject } from "../sys/user-config";
import { ingestTarget } from "../telemetry/tokens";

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

/** A resolved read-only GitHub credential, optionally carrying expiry, viewer login, and stable ETag cache identity. */
export interface ReadCredential {
	token: string;
	viewer?: string;
	expiresAt?: string;
	cacheIdentity?: string;
}

interface CachedToken {
	token: string;
	expiresAt: string;
	viewer?: string;
}

type MemoryEntry = CachedToken | { retryAt: number } | null;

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
 * 3. `kixel.quest` broker (`GET /ingest/github-token?repository=<owner>/<repo>` using `ingest.json`)
 *
 * Returns `null` when no App/override token covers the repository so the caller uses its personal GitHub token.
 */
export function readTokenResolver(options: {
	env?: NodeJS.ProcessEnv;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	warn: (message: string) => void;
}): (repository: Repository) => Promise<ReadCredential | null> {
	const env = options.env ?? process.env;
	const fetchFn = options.fetch ?? globalThis.fetch;
	const now = options.now ?? Date.now;
	const { warn } = options;

	const localMemory = new Map<string, MemoryEntry>();
	const brokerMemory = new Map<string, MemoryEntry>();
	let appClient: Promise<Awaited<ReturnType<typeof githubApp>>> | undefined;
	let warned = false;
	const warnOnce = (message: string) => {
		if (warned) return;
		warned = true;
		warn(message);
	};

	const checkMemory = (store: Map<string, MemoryEntry>, repoKey: string): CachedToken | "skip" | "miss" => {
		if (!store.has(repoKey)) return "miss";
		const hit = store.get(repoKey);
		if (hit === null || hit === undefined) return "skip";
		if ("retryAt" in hit) {
			if (now() < hit.retryAt) return "skip";
			store.delete(repoKey);
			return "miss";
		}
		if (Date.parse(hit.expiresAt) > now() + REFRESH_MARGIN) return hit;
		store.delete(repoKey);
		return "miss";
	};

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

	async function mintLocalApp(
		repository: Repository,
		repoKey: string,
		cacheDir: string,
	): Promise<ReadCredential | null> {
		const local = loadLocalApp();
		if (local === null) return null;
		const cacheIdentity = `app\0${local.id}\0${repoKey}`;
		const memo = checkMemory(localMemory, repoKey);
		if (memo === "skip") return null;
		if (memo !== "miss") return { token: memo.token, viewer: memo.viewer, expiresAt: memo.expiresAt, cacheIdentity };
		const cachePath = join(cacheDir, `${digest(cacheIdentity)}.json`);
		const cached = readCached(cachePath, now());
		if (cached) {
			localMemory.set(repoKey, cached);
			return { token: cached.token, viewer: cached.viewer, expiresAt: cached.expiresAt, cacheIdentity };
		}
		// Keep key import outside the network catch so a corrupt PEM still surfaces as misconfiguration.
		const app = await local.client;
		try {
			const lookup = await app.request(
				`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/installation`,
				await app.jwt(),
			);
			if (lookup.status === 404) {
				await lookup.body?.cancel();
				localMemory.set(repoKey, null);
				return null;
			}
			if (!lookup.ok) {
				await lookup.body?.cancel();
				warnOnce(
					`could not look up GitHub App installation for ${repository.owner}/${repository.repo} (HTTP ${lookup.status}); falling back`,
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
			const entry: CachedToken = { ...minted, ...(viewer ? { viewer } : {}) };
			writeCached(cachePath, entry);
			localMemory.set(repoKey, entry);
			return { token: entry.token, viewer: entry.viewer, expiresAt: entry.expiresAt, cacheIdentity };
		} catch (error) {
			warnOnce(
				`could not mint local GitHub App read token (${error instanceof Error ? error.message : String(error)}); falling back`,
			);
			localMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
			return null;
		}
	}

	async function fetchBroker(
		repository: Repository,
		repoKey: string,
		cacheDir: string,
	): Promise<ReadCredential | null> {
		let target: ReturnType<typeof ingestTarget>;
		try {
			target = ingestTarget(env);
		} catch (error) {
			warnOnce(
				`could not read ingest config for GitHub App read token (${error instanceof Error ? error.message : String(error)}); using personal GitHub token`,
			);
			return null;
		}
		if (target === null) return null;
		const cacheIdentity = `ingest\0${target.url}\0${digest(target.token)}\0${repoKey}`;
		const memo = checkMemory(brokerMemory, repoKey);
		if (memo === "skip") return null;
		if (memo !== "miss") return { token: memo.token, viewer: memo.viewer, expiresAt: memo.expiresAt, cacheIdentity };
		const cachePath = join(cacheDir, `${digest(cacheIdentity)}.json`);
		const cached = readCached(cachePath, now());
		if (cached) {
			brokerMemory.set(repoKey, cached);
			return { token: cached.token, viewer: cached.viewer, expiresAt: cached.expiresAt, cacheIdentity };
		}
		const params = new URLSearchParams({ repository: `${repository.owner}/${repository.repo}` });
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
				brokerMemory.set(repoKey, null);
				return null;
			}
			if (!response.ok) {
				await response.body?.cancel();
				warnOnce(
					`could not read GitHub App token from ${target.url} (HTTP ${response.status}); using personal GitHub token`,
				);
				brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			const minted = parseGitHubReadToken(await response.json());
			const expires = Date.parse(minted.expiresAt);
			if (!Number.isFinite(expires) || expires <= now()) {
				warnOnce(`${target.url} returned an expired GitHub App read token; using personal GitHub token`);
				brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
				return null;
			}
			writeCached(cachePath, minted);
			brokerMemory.set(repoKey, minted);
			return { token: minted.token, viewer: minted.viewer, expiresAt: minted.expiresAt, cacheIdentity };
		} catch (error) {
			warnOnce(
				`could not reach ${target.url} for GitHub App read token (${error instanceof Error ? error.message : String(error)}); using personal GitHub token`,
			);
			brokerMemory.set(repoKey, { retryAt: now() + RETRY_BACKOFF });
			return null;
		}
	}

	return async (repository: Repository): Promise<ReadCredential | null> => {
		const repoKey = `${repository.owner}/${repository.repo}`.toLowerCase();
		const direct = env[GITHUB_READ_TOKEN_ENV]?.trim() ?? "";
		if (direct) {
			const matched = parseDirectReadToken(direct, repoKey);
			if (matched !== null) return { token: matched, viewer: env[GITHUB_VIEWER_ENV]?.trim() || undefined };
		}
		const cacheDir = readTokenCacheDirectory(env);
		const local = await mintLocalApp(repository, repoKey, cacheDir);
		if (local !== null) return local;
		return fetchBroker(repository, repoKey, cacheDir);
	};
}
