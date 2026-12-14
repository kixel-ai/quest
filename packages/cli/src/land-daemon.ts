// The host daemon's shared plumbing: App tokens, state, locks, and the retry loop.
import { createPrivateKey, createSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	array,
	type CachedResponse,
	GitHub,
	type GitHubDependencies,
	object,
	type ResponseCache,
	string,
} from "@kixel-ai/quest-core/github/client";
import type { Repository } from "@kixel-ai/quest-core/core";
import { BOT, git } from "./land";
import { lockFile } from "./lock";

/** A request to GitHub's API as the App itself, signed with its key. */
function appRequest(options: { appId: string }, deps: Pick<GitHubDependencies, "fetch" | "now">) {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const now = Math.floor(deps.now() / 1000);
	const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: options.appId })}`;
	const signature = createSign("RSA-SHA256").update(payload).sign(readFileSync(keyPath())).toString("base64url");
	return async (path: string, body?: unknown): Promise<unknown> => {
		const response = await deps.fetch(`https://api.github.com${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				Authorization: `Bearer ${payload}.${signature}`,
				Accept: "application/vnd.github+json",
				"User-Agent": "quest",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (!response.ok) throw new Error(`GitHub App request failed: HTTP ${response.status}`);
		return response.json();
	};
}

/** Mint a short-lived token for this repository, never the installation's other repositories. */
export async function installationToken(
	repository: Repository,
	options: { appId: string },
	permissions: Record<string, "read" | "write">,
	deps: Pick<GitHubDependencies, "fetch" | "now">,
): Promise<string> {
	const request = appRequest(options, deps);
	const installation = object(await request(`/repos/${repository.owner}/${repository.repo}/installation`));
	return string(
		object(
			await request(`/app/installations/${Number(installation.id)}/access_tokens`, {
				repositories: [repository.repo],
				permissions,
			}),
		).token,
	);
}

/** The App's installations, each as a function minting a token for all of that installation's repositories. */
export async function installations(
	options: { appId: string },
	deps: Pick<GitHubDependencies, "fetch" | "now">,
): Promise<((permissions: Record<string, "read" | "write">) => Promise<string>)[]> {
	const ids: number[] = [];
	for (let page = 1; ; page++) {
		const rows = array(await appRequest(options, deps)(`/app/installations?per_page=100&page=${page}`));
		// GitHub lists a suspended installation but refuses to mint its tokens.
		ids.push(...rows.filter((row) => row.suspended_at == null).map((row) => Number(row.id)));
		if (rows.length < 100) break;
	}
	return ids.map(
		(id) => async (permissions) =>
			string(
				object(await appRequest(options, deps)(`/app/installations/${id}/access_tokens`, { permissions }))
					.token,
			),
	);
}

/** Replace `path` atomically, readable only by the daemon's user. */
export function save(path: string, value: unknown): void {
	writeFileSync(`${path}.new`, JSON.stringify(value), { mode: 0o600 });
	renameSync(`${path}.new`, path);
}

/** A fresh bare repository with no config, objects, or alternates inherited from the user's checkout. */
export function privateRepository(state: string): string {
	const path = join(state, "repository.git");
	if (!existsSync(path)) {
		mkdirSync(path, { mode: 0o700 });
		git(path, ["init", "--bare", "--quiet"]);
		git(path, ["config", "user.name", BOT.GIT_AUTHOR_NAME]);
		git(path, ["config", "user.email", BOT.GIT_AUTHOR_EMAIL]);
	}
	return path;
}

/** The App key's path, never in argv, where any process could read it from /proc. */
export function keyPath(): string {
	const path =
		process.env.QUEST_LAND_KEY ||
		(process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, "github-app-key") : undefined);
	if (!path) throw new Error("set QUEST_LAND_KEY or provide the github-app-key systemd credential");
	return path;
}

/** A base branch as one path component: `/` and `@` escaped, so no two bases share a file name. */
const baseKey = (base: string) => encodeURIComponent(base);

/**
 * systemd's StateDirectory, or the XDG state home, outside any checkout a sandbox might mount, one per
 * repository and base. No repository name contains `@`, so no two pairs share a directory.
 */
export function defaultState(repository: Repository, base: string): string {
	const home =
		process.env.STATE_DIRECTORY ??
		join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "quest-land");
	return join(home, `${repository.owner}-${repository.repo}@${baseKey(base)}`);
}

/** The repository's default branch, which a daemon started without `--base` lands onto. */
export async function defaultBranch(github: GitHub, repository: Repository): Promise<string> {
	const data = await github.graphql(
		"query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name } } }",
		{ owner: repository.owner, name: repository.repo },
	);
	return string(object(object(data.repository).defaultBranchRef).name);
}

/** `repository`'s GitHub ID. */
export async function repositoryId(github: GitHub, repository: Repository): Promise<number> {
	const data = await github.graphql(
		"query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { databaseId } }",
		{ owner: repository.owner, name: repository.repo },
	);
	const id = object(data.repository).databaseId;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
		throw new Error(`GitHub names no ID for ${repository.owner}/${repository.repo}`);
	return id;
}

/** Remaining rate-limit budget observed from GitHub API response headers, per resource. */
export interface RateLimit {
	remaining: number;
	limit: number;
	/** Epoch milliseconds when the window resets, when GitHub reported one. */
	reset?: number;
}

/** Shortest active-build poll interval, when GitHub API quota is healthy. */
export const ACTIVE_MIN_DELAY = 5_000;
/** Upper end of normal active-build polling before low-quota backoff toward {@link IDLE_DELAY}. */
export const ACTIVE_MAX_DELAY = 10_000;
/** Poll interval when idle, and the safety-net cadence for full passes while active. */
export const IDLE_DELAY = 60_000;

/** How soon the daemon runs its next pass: at once, on the short active-build cadence, or on the idle minute cadence. */
export type PassState = "immediate" | "active" | "idle";

/** Record a GitHub response's rate-limit headers per resource, ignoring responses without them. */
export function recordRateLimit(limits: Map<string, RateLimit>, headers: Headers): void {
	const rawRemaining = headers.get("x-ratelimit-remaining");
	const rawLimit = headers.get("x-ratelimit-limit");
	if (rawRemaining === null || rawLimit === null || rawRemaining === "" || rawLimit === "") return;
	const remaining = Number(rawRemaining);
	const limit = Number(rawLimit);
	if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return;
	const rawReset = headers.get("x-ratelimit-reset");
	const resetSeconds = rawReset !== null && rawReset !== "" ? Number(rawReset) : NaN;
	const resource = headers.get("x-ratelimit-resource") || "core";
	limits.set(resource, {
		remaining,
		limit,
		...(Number.isFinite(resetSeconds) && resetSeconds > 0 ? { reset: resetSeconds * 1000 } : {}),
	});
}

/**
 * Adaptive active-build poll interval: 5s when quota is healthy (>=50% remaining), ramping smoothly to 10s
 * down to 20% remaining, then backing off smoothly to 60s at <=5% remaining. Expired windows are ignored.
 */
export function activePollDelay(limits: Iterable<RateLimit>, now: number): number {
	let ratio = 1;
	for (const entry of limits) {
		if (entry.limit <= 0) continue;
		if (entry.reset !== undefined && entry.reset <= now) continue;
		ratio = Math.min(ratio, Math.max(0, entry.remaining) / entry.limit);
	}
	if (ratio >= 0.5) return ACTIVE_MIN_DELAY;
	if (ratio >= 0.2)
		return ACTIVE_MIN_DELAY + Math.round(((0.5 - ratio) / 0.3) * (ACTIVE_MAX_DELAY - ACTIVE_MIN_DELAY));
	if (ratio <= 0.05) return IDLE_DELAY;
	return ACTIVE_MAX_DELAY + Math.round(((0.2 - ratio) / 0.15) * (IDLE_DELAY - ACTIVE_MAX_DELAY));
}

/** In-memory LRU {@link ResponseCache} bounded by entry count and bytes so long-lived daemons revalidate GETs by ETag. */
export function memoryResponseCache(maxEntries = 256, maxBytes = 8 * 1024 * 1024): ResponseCache {
	const entries = new Map<string, { value: CachedResponse; bytes: number }>();
	let total = 0;
	return {
		memoryOnly: true,
		async get(key) {
			const hit = entries.get(key);
			if (!hit) return undefined;
			entries.delete(key);
			entries.set(key, hit);
			return hit.value;
		},
		async set(key, value) {
			const bytes = value.body.length;
			if (bytes > 1024 * 1024 || bytes > maxBytes) return;
			const existing = entries.get(key);
			if (existing) {
				total -= existing.bytes;
				entries.delete(key);
			}
			entries.set(key, { value, bytes });
			total += bytes;
			while (entries.size > maxEntries || total > maxBytes) {
				const oldestKey = entries.keys().next().value;
				if (oldestKey === undefined) break;
				total -= entries.get(oldestKey)!.bytes;
				entries.delete(oldestKey);
			}
		},
	};
}

/** Refresh before expiry and retry a revoked token once; callers never retain an expired token. */
export function apiDependencies(
	mint: () => Promise<string>,
	base: Omit<GitHubDependencies, "token">,
	limits?: Map<string, RateLimit>,
): GitHubDependencies {
	let cached: { token: string; until: number } | undefined;
	return {
		...base,
		token: "quest-api",
		fetch: (async (input, init) => {
			// A merge's fresh, PR-scoped token must not be replaced by the cached queue token.
			const authorization = new Headers(init?.headers).get("Authorization");
			if (authorization && authorization !== "Bearer quest-api") {
				const response = await base.fetch(input, init);
				if (limits) recordRateLimit(limits, response.headers);
				return response;
			}
			const request = async () => {
				if (!cached || base.now() >= cached.until)
					cached = { token: await mint(), until: base.now() + 50 * 60_000 };
				const headers = new Headers(init?.headers);
				headers.set("Authorization", `Bearer ${cached.token}`);
				return base.fetch(input, { ...init, headers });
			};
			let response = await request();
			if (response.status === 401) {
				cached = undefined;
				response = await request();
			}
			if (limits) recordRateLimit(limits, response.headers);
			return response;
		}) as typeof fetch,
	};
}

/** GitHub refuses comments over 65,536 characters. Escaping grows a character at most 5x (`&amp;`). */
export const EXCERPT = 12_000;

/** The end of a log, escaped for `<pre>` and bounded so the comment always posts. */
export function excerpt(tail: string, limit = EXCERPT): string {
	const cut = tail.length > limit ? `…${tail.slice(-limit)}` : tail;
	return cut.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
}

/** An OS lock on `path`, which disappears even after SIGKILL; refuses while another daemon holds it. */
export async function lockCheckout(path: string): Promise<() => void> {
	const release = await lockFile(path);
	if (release === null) throw new Error("another quest land daemon holds this checkout");
	return () => void release();
}

/** Every linked worktree resolves to the same lock per base in the common git directory. */
export function lockRepository(root: string, base: string): Promise<() => void> {
	return lockCheckout(
		join(
			git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
			`quest-land-${baseKey(base)}.lock`,
		),
	);
}

/**
 * Prepare a daemon for `repository`: check the App key, resolve its base in `options` once, from
 * `--base` or `defaultBase`, for the daemon's life, resolve and create its state directory, and hold
 * one lock per checkout's repository and base and one per state directory, whichever two daemons
 * would share, so two watchers never run beside each other on one base while
 * daemons on different bases do. Returns the unlock.
 */
export async function startDaemon(
	root: string,
	repository: Repository,
	options: { state: string; base?: string },
	defaultBase: () => Promise<string>,
): Promise<() => void> {
	// These are startup configuration failures; transient network failures in the loop are recoverable.
	createPrivateKey(readFileSync(keyPath()));
	const base = (options.base ||= await defaultBase());
	options.state = resolve(root, options.state || defaultState(repository, base));
	mkdirSync(options.state, { recursive: true, mode: 0o700 });
	const unlockRepository = await lockRepository(root, base);
	const unlockState = await lockCheckout(join(options.state, "lock")).catch((error: unknown) => {
		unlockRepository();
		throw error;
	});
	return () => {
		unlockState();
		unlockRepository();
	};
}

/** Retry a failed pass independently of the lifetime of the daemon, sleeping by pass state. */
export async function daemonLoop(
	iteration: () => Promise<PassState>,
	deps: Pick<GitHubDependencies, "sleep" | "warn">,
	stopped = () => false,
	activeDelay: () => number = () => ACTIVE_MIN_DELAY,
): Promise<void> {
	let backoff = 1000;
	while (!stopped()) {
		let delay = 0;
		try {
			const state = await iteration();
			backoff = 1000;
			if (state === "active") delay = activeDelay();
			else if (state === "idle") delay = IDLE_DELAY;
		} catch (error) {
			deps.warn(
				`quest land: ${error instanceof Error ? error.message : String(error)}; retrying in ${backoff / 1000}s`,
			);
			delay = backoff;
			backoff = Math.min(backoff * 2, IDLE_DELAY);
		}
		if (delay > 0) await deps.sleep(delay);
	}
}
