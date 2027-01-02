// The host daemon's shared plumbing: App tokens, state, locks, and the retry loop.
import { createPrivateKey, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lockFile } from "@kixel-ai/quest-cli/sys/lock";
import type { Repository } from "@kixel-ai/quest-core/forge";
import {
	type GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	GitHubOutage,
	limited,
	object,
	repositoryPath,
	string,
	unanswered,
} from "@kixel-ai/quest-github/client";
import { type GitHubApp, githubApp } from "@kixel-ai/quest-protocol/github-app";
import { BOT } from "./land";
import { cachedToken, git } from "./land-git";

/** GitHub would not mint a token with the permissions asked for, which the App's installation lacks. */
export class PermissionRefused extends Error {}

/** One App per watcher, whose App ID and key path are fixed at startup. All token scopes share its clock. */
export function landApp(appId: string, deps: Pick<GitHubDependencies, "fetch" | "now">): Promise<GitHubApp> {
	const key = readFileSync(keyPath(), "utf8");
	// GitHub hands out PKCS#1. Also accept keys stored as PKCS#8, as the daemon has always done.
	const pem = key.startsWith("-----BEGIN PRIVATE KEY-----")
		? createPrivateKey(key).export({ type: "pkcs1", format: "pem" }).toString()
		: key;
	return githubApp({ id: Number(appId), pem, userAgent: "quest", fetch: deps.fetch, now: deps.now });
}

/** Mint a short-lived token for this repository, never the installation's other repositories. */
export async function installationToken(
	repository: Repository,
	app: GitHubApp,
	permissions: Record<string, "read" | "write">,
	signal?: AbortSignal,
): Promise<string> {
	const outage = (error: unknown): never => {
		signal?.throwIfAborted();
		throw new GitHubOutage(`GitHub App request failed: ${String(error)}`, { cause: error });
	};
	const request = async (path: string, body?: object) => {
		const response = await app
			.request(path, await app.jwt(), { signal, ...(body && { method: "POST", body }) })
			.catch(outage);
		if (!response.ok) {
			let reason = "";
			if (response.status === 403) reason = await response.text().catch(outage);
			else await response.body?.cancel();
			const refusal = `GitHub App request failed: HTTP ${response.status}`;
			if (response.status === 422) throw new PermissionRefused(refusal);
			throw limited(response, reason) || response.status >= 500 ? new GitHubOutage(refusal) : new Error(refusal);
		}
		return object(JSON.parse(await response.text().catch(outage)));
	};
	const { id } = await request(`${repositoryPath(repository)}/installation`);
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("invalid GitHub installation ID");
	const minted = await request(`/app/installations/${id}/access_tokens`, {
		repositories: [repository.repo],
		permissions,
	});
	return string(minted.token);
}

/**
 * One third of systemd's 90s stop limit. Process groups get 10s grace and up to 10s to
 * confirm the kill, concurrently with each other and the remaining alert deliveries.
 */
export class Shutdown {
	private readonly work = new AbortController();
	private readonly budget = new AbortController();
	readonly stop = this.work.signal;
	readonly deadline = this.budget.signal;
	private until = Infinity;
	private timer?: ReturnType<typeof setTimeout>;

	halt(milliseconds = 30_000): void {
		if (this.stop.aborted) return;
		this.until = performance.now() + milliseconds;
		this.timer = setTimeout(() => this.budget.abort(), Math.max(0, this.until - performance.now()));
		this.work.abort();
	}

	/** Check between synchronous cleanup steps too, where the timer cannot run. */
	expired(): boolean {
		if (performance.now() >= this.until) this.budget.abort();
		return this.deadline.aborted;
	}

	/** A stray descriptor must not keep the service alive past the budget even after drain returned. */
	close(): void {
		this.timer?.unref();
	}
}

/** Whether the daemon's stop cut the step short, as it ends every wait. */
export const interrupted = (error: unknown): boolean => error instanceof Error && error.name === "AbortError";

/**
 * Whether a step failed for GitHub, the network, or the daemon's stop, which says nothing about the pull request it was
 * for, so it never counts toward giving up on one.
 */
export const transient = (error: unknown): boolean =>
	unanswered(error) || (error instanceof GitHubGraphQLError && error.outage);

/** What a file being replaced is written as first, after the file's own name. */
export const DRAFT = /\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.new$/;

/** Read a JSON state file when it exists, or return `fallback`. */
export function readJson<T>(path: string): T | undefined;
export function readJson<T>(path: string, fallback: T): T;
export function readJson<T>(path: string, fallback?: T): T | undefined {
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

/**
 * Replace `path` atomically and durably, readable only by the daemon's user: a crash or a power loss leaves the old
 * value or the new one, never part of either. With `backup` the value it replaces stays at `<path>.prev`.
 */
export function save(path: string, value: unknown, backup = false): void {
	const draft = `${path}.${randomUUID()}.new`;
	try {
		const file = openSync(draft, "wx", 0o600);
		try {
			writeFileSync(file, JSON.stringify(value));
			fsyncSync(file);
		} finally {
			closeSync(file);
		}
		if (backup) {
			if (existsSync(path)) {
				const link = `${path}.${randomUUID()}.new`;
				linkSync(path, link);
				renameSync(link, `${path}.prev`);
				// Renaming between two links of one file, as after a crash before the rename below, does nothing.
				rmSync(link, { force: true });
			} else rmSync(`${path}.prev`, { force: true });
		}
		renameSync(draft, path);
	} catch (error) {
		rmSync(draft, { force: true });
		throw error;
	}
	// Windows cannot open a directory, and flushes a rename itself.
	if (process.platform === "win32") return;
	const directory = openSync(dirname(path), "r");
	try {
		fsyncSync(directory);
	} finally {
		closeSync(directory);
	}
}

/** Durable state kept with backups: losing either can repeat or abandon a landing. */
export const QUEUE_STATE = "queue.json";
/** The state files a daemon rebuilds from GitHub, at worst repeating a comment, a filing, or an alert. */
const CACHES = ["watch.json", "queue-checks.json", "runner-health.json", "red.json", "landing.json", "alerts.json"];
/** State whose loss could repeat a landing, so an unreadable file must restore its backup or stop the daemon. */
const DURABLE = [QUEUE_STATE, "dependabot.json"];

/** Whether `path` holds a JSON object, as every state file here does. */
function readable(path: string): boolean {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof value === "object" && value !== null && !Array.isArray(value);
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
}

/**
 * Set aside each state file in `state` a disk failure left unreadable, as `<name>.corrupt`, so one never fails every
 * pass of every restart: a cache starts afresh, and the queue goes back to its backup. A queue whose backup is
 * unreadable too fails, since starting either afresh could repeat or abandon a landing.
 */
export function recoverState(state: string, warn: (line: string) => void): void {
	for (const name of [...DURABLE, ...CACHES]) {
		const path = join(state, name);
		if (!existsSync(path) || readable(path)) continue;
		const backup = `${path}.prev`;
		const restorable = DURABLE.includes(name) && existsSync(backup);
		if (restorable && !readable(backup))
			throw new Error(`${path} and its backup are both unreadable; finish any landing by hand, then remove them`);
		renameSync(path, `${path}.corrupt`);
		// No backup means this was the queue's first save, so what it replaced was an empty queue.
		if (restorable) renameSync(backup, path);
		warn(
			`quest land: ${path} is unreadable, so it was moved to ${name}.corrupt and ${restorable ? "its backup restored" : "starts afresh"}`,
		);
	}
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
		process.env.STATE_DIRECTORY ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "quest-land");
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
	if (ratio >= 0.2) return ACTIVE_MIN_DELAY + Math.round(((0.5 - ratio) / 0.3) * (ACTIVE_MAX_DELAY - ACTIVE_MIN_DELAY));
	if (ratio <= 0.05) return IDLE_DELAY;
	return ACTIVE_MAX_DELAY + Math.round(((0.2 - ratio) / 0.15) * (IDLE_DELAY - ACTIVE_MAX_DELAY));
}

/** Refresh before expiry and retry a revoked token once; callers never retain an expired token. */
export function apiDependencies(
	mint: () => Promise<string>,
	base: Omit<GitHubDependencies, "token">,
	limits?: Map<string, RateLimit>,
): GitHubDependencies {
	const cached = cachedToken(mint, () => base.now());
	const identity = randomUUID();
	return {
		...base,
		token: cached.token,
		invalidateToken: cached.invalidate,
		// Each permission scope owns one in-memory cache for the watcher's lifetime, across token rotations.
		cacheIdentity: base.cacheIdentity ?? (() => identity),
		onRateLimit: limits ? (headers) => recordRateLimit(limits, headers) : base.onRateLimit,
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
		join(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), `quest-land-${baseKey(base)}.lock`),
	);
}

/**
 * Prepare a daemon for `repository`: resolve its base in `options` once, from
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
	options.base ||= await defaultBase();
	const base = options.base;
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

/**
 * Retry a failed pass independently of the lifetime of the daemon, sleeping by pass state, until `stopped`, which
 * `sleep` must wake for by rejecting.
 */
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
			if (stopped() && interrupted(error)) return;
			deps.warn(
				`quest land: ${error instanceof Error ? error.message : String(error)}; retrying in ${backoff / 1000}s`,
			);
			delay = backoff;
			backoff = Math.min(backoff * 2, IDLE_DELAY);
		}
		if (delay === 0) continue;
		try {
			await deps.sleep(delay);
		} catch (error) {
			if (!stopped()) throw error;
		}
	}
}
