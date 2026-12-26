// Pool of GitHub Apps for brokering single-repository read-only CLI tokens: round-robins across configured Apps
// covering a repository, tracks per-installation rate-limit exhaustion, and fails over cleanly when one App's quota
// is spent.

import { createHash } from "node:crypto";
import { array, link, object, string } from "@kixel-ai/quest-github/client";
import type { GitHubApp, MintedToken } from "@kixel-ai/quest-protocol/github-app";

/** Read-only permissions minted for CLI forge reads on one admitted repository. */
export const CLI_READ_SCOPE = {
	permissions: {
		actions: "read",
		checks: "read",
		contents: "read",
		issues: "read",
		pull_requests: "read",
		statuses: "read",
	},
} as const;

/** Server-side refresh margin so handed-out CLI read tokens always have at least ten minutes left. */
const CLI_READ_MARGIN = 10 * 60_000;
/** How long a read token that replaced a rejected one stands before another rejection may replace it. */
const REJECTION_COOLDOWN = 30_000;
/** Bounds on how long a client-reported exhaustion cools down an App installation. */
const MIN_EXHAUST_COOLDOWN = 60_000;
const DEFAULT_EXHAUST_COOLDOWN = 5 * 60_000;
const MAX_EXHAUST_COOLDOWN = 65 * 60_000;
/** How long an extra read App's installation map and per-repo misses stay cached. */
const INSTALLATIONS_TTL = 15 * 60_000;
const REPO_MISS_TTL = 5 * 60_000;
const LOOKUP_RETRY_TTL = 60_000;

/** Every App installation covering the requested repository is rate-limited until at least {@link resetAt}. */
export class AllAppsExhaustedError extends Error {
	constructor(readonly resetAt: number) {
		super(`all GitHub App read installations are rate-limited until ${new Date(resetAt).toISOString()}`);
	}
}

/** One GitHub App participating in the read-token broker pool. */
export interface ReadTokenApp {
	id: number;
	client: GitHubApp;
	/** Primary App uses the admitted installation ID directly without looking up its own installation. */
	primary?: true;
}

/** Extra App ID and PEM file path parsed from `GITHUB_READ_APPS`. */
export interface ReadAppSpec {
	id: number;
	pemPath: string;
}

/** Optional rotation context for {@link ReadTokenPool.readToken}. */
export interface ReadTokenOptions {
	/** Lowercase `owner/repo` name, used by extra read Apps to find their own installation. */
	repositoryName?: string;
	/** Hex SHA-256 digests of tokens whose primary GitHub rate limit is spent. */
	exhausted?: readonly string[];
	/** Epoch ms when the most recently exhausted token's primary GitHub rate limit resets. */
	resetAt?: number;
}

const sha256Hex = (token: string) => createHash("sha256").update(token).digest("hex");

/** Share one run per key among concurrent calls while it is in flight. */
function flights<K, T>() {
	const running = new Map<K, Promise<T>>();
	return (key: K, work: () => Promise<T>): Promise<T> => {
		const joined = running.get(key);
		if (joined) return joined;
		const started = work().finally(() => running.delete(key));
		running.set(key, started);
		return started;
	};
}

/**
 * Parse `GITHUB_READ_APPS` as comma-separated `<appId>=<pemPath>` entries, rejecting malformed entries, duplicate IDs,
 * or any ID matching the primary `GITHUB_APP_ID`.
 */
export function parseReadApps(list: string, primaryAppId: number): ReadAppSpec[] {
	const entries = list
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	const seen = new Set<number>([primaryAppId]);
	const specs: ReadAppSpec[] = [];
	for (const entry of entries) {
		const match = /^([1-9]\d*)=(.+)$/.exec(entry);
		if (match === null) throw new Error("GITHUB_READ_APPS expects comma-separated `<appId>=<pemPath>` entries");
		const id = Number(match[1]);
		const pemPath = match[2]!.trim();
		if (!Number.isSafeInteger(id) || id < 1 || pemPath === "")
			throw new Error("GITHUB_READ_APPS expects comma-separated `<appId>=<pemPath>` entries");
		if (seen.has(id))
			throw new Error(`GITHUB_READ_APPS lists GitHub App ${id} more than once (or repeats GITHUB_APP_ID)`);
		seen.add(id);
		specs.push({ id, pemPath });
	}
	return specs;
}

interface CachedReadToken {
	token: string;
	sha256: string;
	expiresAt: string;
	expires: number;
	/** When it replaced a rejected token. */
	replaced?: number;
}

interface MintedRecord {
	appId: number;
	installationId: number;
	repositoryId: number;
	expires: number;
}

interface ExtraAppState {
	/** Lowercase owner login -> installation ID and whether it covers all repositories. */
	owners?: { byLogin: Map<string, { id: number; all: boolean }>; until: number };
	/** Lowercase `owner/repo` -> installation ID (or null when uncovered) until expiry. */
	repos: Map<string, { id: number | null; until: number }>;
	refreshing: ReturnType<typeof flights<string, Map<string, { id: number; all: boolean }> | null>>;
	resolving: ReturnType<typeof flights<string, number | null>>;
}

/**
 * Multi-App single-repository read-token broker. Round-robins across healthy Apps covering a repository so fleet load
 * spreads evenly across independent installation quotas, and cools down an exhausted `(appId, installationId)` until
 * its rate limit resets when a client reports a minted token's digest.
 */
export function readTokenPool(apps: readonly ReadTokenApp[]) {
	if (apps.length === 0) throw new Error("readTokenPool requires at least one GitHub App");
	const cached = new Map<string, CachedReadToken>();
	const minted = new Map<string, MintedRecord>();
	const exhaustedUntil = new Map<string, number>();
	const cursors = new Map<number, number>();
	const mints = flights<string, MintedToken>();
	const extraState = new Map<number, ExtraAppState>();
	for (const app of apps) {
		if (!app.primary) extraState.set(app.id, { repos: new Map(), refreshing: flights(), resolving: flights() });
	}

	async function listInstallations(
		app: ReadTokenApp,
		now: number,
	): Promise<Map<string, { id: number; all: boolean }> | null> {
		const state = extraState.get(app.id)!;
		if (state.owners && state.owners.until > now) return state.owners.byLogin;
		return state.refreshing("installations", async () => {
			if (state.owners && state.owners.until > now) return state.owners.byLogin;
			try {
				const byLogin = new Map<string, { id: number; all: boolean }>();
				let next: string | undefined = "/app/installations?per_page=100";
				while (next) {
					const response = await app.client.request(next, await app.client.jwt());
					if (!response.ok) {
						await response.body?.cancel();
						return state.owners?.byLogin ?? null;
					}
					for (const row of array(await response.json(), "app installations")) {
						const id = Number(row.id);
						const login = string(object(row.account, "installation account").login, "account.login").toLowerCase();
						if (Number.isSafeInteger(id) && id > 0) byLogin.set(login, { id, all: row.repository_selection === "all" });
					}
					next = link(response, "next");
				}
				state.owners = { byLogin, until: now + INSTALLATIONS_TTL };
				return byLogin;
			} catch {
				return state.owners?.byLogin ?? null;
			}
		});
	}

	async function resolveInstallation(app: ReadTokenApp, repositoryName: string, now: number): Promise<number | null> {
		const state = extraState.get(app.id)!;
		const key = repositoryName.toLowerCase();
		const known = state.repos.get(key);
		if (known && known.until > now) return known.id;
		return state.resolving(key, async () => {
			const cachedRepo = state.repos.get(key);
			if (cachedRepo && cachedRepo.until > now) return cachedRepo.id;
			const slash = key.indexOf("/");
			if (slash <= 0 || slash === key.length - 1) return null;
			const owner = key.slice(0, slash);
			const repo = key.slice(slash + 1);
			const owners = await listInstallations(app, now);
			if (owners !== null) {
				const org = owners.get(owner);
				if (org === undefined) {
					state.repos.set(key, { id: null, until: now + REPO_MISS_TTL });
					return null;
				}
				if (org.all) return org.id;
			}
			try {
				const response = await app.client.request(
					`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
					await app.client.jwt(),
				);
				if (response.status === 404) {
					await response.body?.cancel();
					state.repos.set(key, { id: null, until: now + REPO_MISS_TTL });
					return null;
				}
				if (!response.ok) {
					await response.body?.cancel();
					state.repos.set(key, { id: null, until: now + LOOKUP_RETRY_TTL });
					return null;
				}
				const id = Number(object(await response.json(), "repo installation").id);
				if (!Number.isSafeInteger(id) || id < 1) {
					state.repos.set(key, { id: null, until: now + LOOKUP_RETRY_TTL });
					return null;
				}
				state.repos.set(key, { id, until: now + INSTALLATIONS_TTL });
				return id;
			} catch {
				state.repos.set(key, { id: null, until: now + LOOKUP_RETRY_TTL });
				return null;
			}
		});
	}

	function clampCooldown(resetAt: number | undefined, now: number): number {
		if (resetAt === undefined || !Number.isFinite(resetAt)) return now + DEFAULT_EXHAUST_COOLDOWN;
		return Math.min(Math.max(resetAt, now + MIN_EXHAUST_COOLDOWN), now + MAX_EXHAUST_COOLDOWN);
	}

	function prune(now: number): void {
		for (const [key, entry] of cached) if (entry.expires <= now + CLI_READ_MARGIN) cached.delete(key);
		for (const [digest, record] of minted) if (record.expires <= now) minted.delete(digest);
		for (const [key, until] of exhaustedUntil) if (until <= now) exhaustedUntil.delete(key);
	}

	function evictInstallation(instKey: string): void {
		const prefix = `${instKey}:`;
		for (const key of cached.keys()) if (key.startsWith(prefix)) cached.delete(key);
	}

	async function readToken(
		installation: number,
		repository: number,
		now = Date.now(),
		rejected?: string,
		options?: ReadTokenOptions,
	): Promise<MintedToken> {
		prune(now);

		// Evict a 401-rejected token if it is still the cached one and outside the replacement cooldown.
		const replacedKeys = new Set<string>();
		if (rejected !== undefined) {
			const record = minted.get(rejected);
			if (record !== undefined && record.repositoryId === repository) {
				const key = `${record.appId}:${record.installationId}:${repository}`;
				const hit = cached.get(key);
				if (
					hit !== undefined &&
					hit.sha256 === rejected &&
					(hit.replaced === undefined || now - hit.replaced >= REJECTION_COOLDOWN)
				) {
					cached.delete(key);
					replacedKeys.add(key);
				}
			}
		}

		// Record per-installation exhaustion for any exhausted digest this server actually minted.
		const exhaustedList = options?.exhausted ?? [];
		const exhaustedSet = new Set(exhaustedList);
		for (let i = 0; i < exhaustedList.length; i++) {
			const digest = exhaustedList[i]!;
			const record = minted.get(digest);
			if (record === undefined) continue;
			const instKey = `${record.appId}:${record.installationId}`;
			const existing = exhaustedUntil.get(instKey) ?? 0;
			const isLatest = i === exhaustedList.length - 1;
			// Only apply the request's resetAt to the latest exhausted token, or an installation not yet cooled down.
			const nextUntil =
				isLatest || existing <= now
					? Math.max(existing, clampCooldown(isLatest ? options?.resetAt : undefined, now))
					: existing;
			exhaustedUntil.set(instKey, nextUntil);
			evictInstallation(instKey);
		}

		const count = apps.length;
		const start = (cursors.get(repository) ?? 0) % count;

		let earliestReset = Infinity;
		let lastError: unknown;

		for (let offset = 0; offset < count; offset++) {
			const index = (start + offset) % count;
			const app = apps[index]!;
			const inst = app.primary
				? installation
				: options?.repositoryName
					? await resolveInstallation(app, options.repositoryName, now)
					: null;
			if (inst === null) continue;
			const instKey = `${app.id}:${inst}`;
			const until = exhaustedUntil.get(instKey);
			if (until !== undefined && until > now) {
				earliestReset = Math.min(earliestReset, until);
				continue;
			}
			const cacheKey = `${instKey}:${repository}`;
			const hit = cached.get(cacheKey);
			if (hit !== undefined && hit.expires > now + CLI_READ_MARGIN && !exhaustedSet.has(hit.sha256)) {
				// On a single-App pool, return a cooldown-protected rejected token rather than minting again;
				// on a multi-App pool, skip to another healthy App if possible.
				if (hit.sha256 === rejected && count > 1) continue;
				cursors.set(repository, (index + 1) % count);
				return { token: hit.token, expiresAt: hit.expiresAt };
			}
			try {
				const fresh = await mints(cacheKey, async () => {
					const tokenMinted = await app.client.mint(inst, { repositories: [repository], ...CLI_READ_SCOPE });
					const expires = Date.parse(tokenMinted.expiresAt);
					const sha256 = sha256Hex(tokenMinted.token);
					cached.set(cacheKey, {
						...tokenMinted,
						sha256,
						expires,
						replaced: replacedKeys.has(cacheKey) ? now : undefined,
					});
					minted.set(sha256, { appId: app.id, installationId: inst, repositoryId: repository, expires });
					return tokenMinted;
				});
				cursors.set(repository, (index + 1) % count);
				return fresh;
			} catch (error) {
				lastError = error;
				if (!app.primary && options?.repositoryName && /HTTP (?:404|422)\b/.test(String(error))) {
					extraState.get(app.id)?.repos.set(options.repositoryName.toLowerCase(), {
						id: null,
						until: now + REPO_MISS_TTL,
					});
				}
			}
		}

		if (earliestReset < Infinity) throw new AllAppsExhaustedError(earliestReset);
		throw lastError ?? new Error(`no GitHub App installation covers repository ${repository}`);
	}

	return { readToken };
}
