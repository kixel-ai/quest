// Pool of GitHub Apps for brokering single-repository read-only CLI tokens: round-robins across configured Apps
// covering a repository, verifies client-reported rate-limit exhaustion against GitHub's zero-cost `/rate_limit`
// endpoint before cooling down an installation, and supplies failover tokens for admission push checks.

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
/** Bounds on how long a confirmed exhaustion cools down an App installation. */
const MIN_EXHAUST_COOLDOWN = 60_000;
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
}

const sha256Hex = (token: string) => createHash("sha256").update(token).digest("hex");

/** Share one run per key among concurrent calls while it is in flight. */
export function flights<K, T>() {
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
	token: string;
	expires: number;
}

/** Only a confirmed miss (null) rules an App out when deciding whether every installation is spent. */
type InstallationLookup = number | null | "unavailable";

interface ExtraAppState {
	/** Lowercase owner login -> installation ID and whether it covers all repositories. */
	owners?: { byLogin: Map<string, { id: number; all: boolean }>; until: number };
	/** Lowercase `owner/repo` -> installation lookup until expiry. */
	repos: Map<string, { id: InstallationLookup; until: number }>;
	refreshing: ReturnType<typeof flights<string, Map<string, { id: number; all: boolean }> | null>>;
	resolving: ReturnType<typeof flights<string, InstallationLookup>>;
}

/** An App installation that can check repository permissions or mint read tokens. */
export interface PoolInstallation {
	appId: number;
	installationId: number;
	client: GitHubApp;
	/** Mark this installation rate-limited until `resetAt` (epoch ms on host clock), evicting its cached read tokens. */
	markExhausted(resetAt: number): number;
}

/**
 * Multi-App single-repository read-token broker. Round-robins across healthy Apps covering a repository so fleet load
 * spreads evenly across independent installation quotas, confirms client-reported exhaustion via GitHub's zero-cost
 * `/rate_limit` endpoint before cooling down an installation, and exposes healthy installations for push checks.
 */
export function readTokenPool(apps: readonly ReadTokenApp[]) {
	if (apps.length === 0) throw new Error("readTokenPool requires at least one GitHub App");
	const appById = new Map(apps.map((app) => [app.id, app]));
	const cached = new Map<string, CachedReadToken>();
	const minted = new Map<string, MintedRecord>();
	const cooldowns = new Map<string, { core: number; graphql: number }>();
	const cursors = new Map<number, number>();
	const mints = flights<string, MintedToken>();
	const probes = flights<string, void>();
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
						console.error(`GitHub read App ${app.id}: GET ${next} answered HTTP ${response.status}`);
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
			} catch (error) {
				console.error(`GitHub read App ${app.id}: failed to list installations`, error);
				return state.owners?.byLogin ?? null;
			}
		});
	}

	async function resolveInstallation(
		app: ReadTokenApp,
		repositoryName: string,
		now: number,
	): Promise<InstallationLookup> {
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
				// A stale list can still supply an ID, but cannot rule out a new installation.
				if (org === undefined && state.owners && state.owners.until > now) {
					state.repos.set(key, { id: null, until: now + REPO_MISS_TTL });
					return null;
				}
				if (org?.all) return org.id;
			}
			try {
				const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`;
				const response = await app.client.request(path, await app.client.jwt());
				if (response.status === 404) {
					await response.body?.cancel();
					state.repos.set(key, { id: null, until: now + REPO_MISS_TTL });
					return null;
				}
				if (!response.ok) {
					await response.body?.cancel();
					throw new Error(`GET ${path} answered HTTP ${response.status}`);
				}
				const id = Number(object(await response.json(), "repo installation").id);
				if (!Number.isSafeInteger(id) || id < 1) throw new Error(`GET ${path} returned an invalid installation ID`);
				state.repos.set(key, { id, until: now + INSTALLATIONS_TTL });
				return id;
			} catch (error) {
				console.error(`GitHub read App ${app.id}: installation lookup for ${key} failed`, error);
				state.repos.set(key, { id: "unavailable", until: now + LOOKUP_RETRY_TTL });
				return "unavailable";
			}
		});
	}

	function clampCooldown(resetAt: number, now: number): number {
		return Math.min(Math.max(resetAt, now + MIN_EXHAUST_COOLDOWN), now + MAX_EXHAUST_COOLDOWN);
	}

	function prune(now: number): void {
		for (const [key, entry] of cached) if (entry.expires <= now + CLI_READ_MARGIN) cached.delete(key);
		for (const [digest, record] of minted) if (record.expires <= now) minted.delete(digest);
		for (const [key, { core, graphql }] of cooldowns) if (core <= now && graphql <= now) cooldowns.delete(key);
	}

	function evictInstallation(instKey: string): void {
		const prefix = `${instKey}:`;
		for (const key of cached.keys()) if (key.startsWith(prefix)) cached.delete(key);
	}

	/** CLI tokens serve both APIs, so both quotas must have recovered. */
	function readReset(instKey: string): number {
		const until = cooldowns.get(instKey);
		return until ? Math.max(until.core, until.graphql) : 0;
	}

	function markExhausted(instKey: string, bucket: "core" | "graphql", resetAt: number, now: number): number {
		const until = cooldowns.get(instKey) ?? { core: 0, graphql: 0 };
		until[bucket] = Math.max(until[bucket], clampCooldown(resetAt, now));
		cooldowns.set(instKey, until);
		evictInstallation(instKey);
		return until[bucket];
	}

	/**
	 * Confirm a client's exhaustion claim against GitHub's zero-cost `GET /rate_limit` using the minted token itself,
	 * recording each confirmed reset separately on this server's clock.
	 */
	async function confirmExhausted(digest: string, record: MintedRecord, now: number): Promise<void> {
		const app = appById.get(record.appId);
		if (app === undefined) return;
		return probes(digest, async () => {
			try {
				const response = await app.client.request("/rate_limit", record.token);
				if (!response.ok) {
					await response.body?.cancel();
					return;
				}
				const data = object(await response.json(), "rate_limit");
				const resources = object(data.resources, "rate_limit.resources");
				const offset = app.client.clockOffset();
				for (const bucket of ["core", "graphql"] as const) {
					const raw = resources[bucket];
					if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
					const info = raw as Record<string, unknown>;
					if (info.remaining === 0 && typeof info.reset === "number" && Number.isFinite(info.reset)) {
						markExhausted(`${app.id}:${record.installationId}`, bucket, info.reset * 1000 - offset, now);
					}
				}
			} catch (error) {
				console.error(`GitHub read App ${record.appId}: /rate_limit confirmation failed`, error);
			}
		});
	}

	/**
	 * Push checks use only REST. Keep GraphQL-only exhaustion out of the candidate decision, and return the first
	 * core reset so even an entirely cooled pool can answer without another GitHub call.
	 */
	async function installations(primaryInstallation: number, repositoryName: string, now = Date.now()) {
		prune(now);
		const candidates: PoolInstallation[] = [];
		let earliestReset = Infinity;
		let unresolved = false;
		for (const app of apps) {
			const inst = app.primary ? primaryInstallation : await resolveInstallation(app, repositoryName, now);
			if (inst === null) continue;
			if (inst === "unavailable") {
				unresolved = true;
				continue;
			}
			const instKey = `${app.id}:${inst}`;
			const until = cooldowns.get(instKey)?.core ?? 0;
			if (until > now) {
				earliestReset = Math.min(earliestReset, until);
				continue;
			}
			candidates.push({
				appId: app.id,
				installationId: inst,
				client: app.client,
				markExhausted: (resetAt) => markExhausted(instKey, "core", resetAt, now),
			});
		}
		return { candidates, unresolved, earliestReset };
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

		// Confirm client-reported exhaustion with GitHub's zero-cost `/rate_limit` before cooling down an installation.
		// Only digests minted for the authorized repository are accepted.
		for (const digest of options?.exhausted ?? []) {
			const record = minted.get(digest);
			if (record === undefined || record.repositoryId !== repository) continue;
			const instKey = `${record.appId}:${record.installationId}`;
			// A spent GraphQL quota says nothing of core, which push checks fail over on.
			if ((cooldowns.get(instKey)?.core ?? 0) > now) continue;
			await confirmExhausted(digest, record, now);
		}

		const count = apps.length;
		const start = (cursors.get(repository) ?? 0) % count;

		let earliestReset = Infinity;
		let lastError: unknown;
		let replacement: { key: string; index: number } | undefined;

		for (let offset = 0; offset < count; offset++) {
			const index = (start + offset) % count;
			const app = apps[index]!;
			const inst = app.primary
				? installation
				: options?.repositoryName
					? await resolveInstallation(app, options.repositoryName, now)
					: null;
			if (inst === null) continue;
			if (inst === "unavailable") {
				lastError ??= new Error(`GitHub read App ${app.id}: installation lookup for repository ${repository} failed`);
				continue;
			}
			const instKey = `${app.id}:${inst}`;
			const until = readReset(instKey);
			if (until > now) {
				earliestReset = Math.min(earliestReset, until);
				continue;
			}
			const cacheKey = `${instKey}:${repository}`;
			const hit = cached.get(cacheKey);
			if (hit !== undefined && hit.expires > now + CLI_READ_MARGIN) {
				// Prefer any other App that can serve this repository over a token its caller just rejected.
				if (hit.sha256 === rejected) {
					replacement = { key: cacheKey, index };
					continue;
				}
				cursors.set(repository, (index + 1) % count);
				return { token: hit.token, expiresAt: hit.expiresAt };
			}
			try {
				const fresh = await mints(cacheKey, async () => {
					const tokenMinted = await app.client.mint(inst, { repositories: [repository], ...CLI_READ_SCOPE });
					const expires = Date.parse(tokenMinted.expiresAt);
					const sha256 = sha256Hex(tokenMinted.token);
					if (readReset(instKey) <= now) {
						cached.set(cacheKey, {
							...tokenMinted,
							sha256,
							expires,
							replaced: replacedKeys.has(cacheKey) ? now : undefined,
						});
					}
					minted.set(sha256, {
						appId: app.id,
						installationId: inst,
						repositoryId: repository,
						token: tokenMinted.token,
						expires,
					});
					return tokenMinted;
				});
				const cooledAfterMint = readReset(instKey);
				if (cooledAfterMint > now) {
					earliestReset = Math.min(earliestReset, cooledAfterMint);
					continue;
				}
				cursors.set(repository, (index + 1) % count);
				return fresh;
			} catch (error) {
				lastError = error;
				if (!app.primary && options?.repositoryName && /HTTP 404\b/.test(String(error))) {
					extraState.get(app.id)?.repos.set(options.repositoryName.toLowerCase(), {
						id: null,
						until: now + REPO_MISS_TTL,
					});
				} else {
					console.error(`GitHub read App ${app.id}: mint for repository ${repository} failed`, error);
					if (!app.primary && options?.repositoryName && /HTTP 422\b/.test(String(error))) {
						extraState.get(app.id)?.repos.set(options.repositoryName.toLowerCase(), {
							id: null,
							until: now + REPO_MISS_TTL,
						});
					}
				}
			}
		}

		// No other App could serve, so its replacement, or whatever a concurrent rejection replaced that with, still can.
		const kept = replacement && cached.get(replacement.key);
		if (replacement && kept) {
			cursors.set(repository, (replacement.index + 1) % count);
			return { token: kept.token, expiresAt: kept.expiresAt };
		}
		// Prefer a transient mint error (503) over rate-limit exhaustion (429) so one flaky App doesn't look spent.
		if (lastError !== undefined) throw lastError;
		if (earliestReset < Infinity) throw new AllAppsExhaustedError(earliestReset);
		throw new Error(`no GitHub App installation covers repository ${repository}`);
	}

	return { readToken, installations };
}
