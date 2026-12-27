// The CLI's side of the GitHub client: PR arguments, git remotes, and the token, which need a checkout or Node.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { PullRequest, Repository } from "@kixel-ai/quest-core/forge";
import type {
	CredentialSource,
	GitHubDependencies,
	GitHubReadDependencies,
	ResponseCache,
} from "@kixel-ai/quest-github/client";
import { GitError, git } from "../sys/git";
import { diskResponseCache, responseCacheDirectory } from "../sys/response-cache";

/** The PR a GitHub PR URL names, or null for anything else. */
export function parsePull(value: string): PullRequest | null {
	const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#].*)?$/.exec(value);
	return match && { owner: match[1], repo: match[2], number: Number(match[3]) };
}

/**
 * A git remote, read once per command so repeated lookups spawn no more git:
 * its URLs as configured, and the URLs git uses after `insteadOf` rewrites.
 */
export interface Remote {
	name: string;
	/** `remote.<name>.url`, and `.pushurl` or `null` when unset, as configured: the last value of each, as `git config --get` prints. */
	configured: { fetch: string; push: string | null };
	/** The URLs fetches and pushes use, as `git remote get-url [--push]` prints them. */
	used(): { fetch: string; push: string };
}

/**
 * Read `name` from the repository at `root` with one git process, or `null`
 * when it has no configured URL. Only when the configuration rewrites URLs do
 * the rewritten ones cost another, on first use.
 */
export function readRemote(root: string, name: string): Remote | null {
	const key = `remote.${name}.`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// Every value in order: the last is what `git config --get` prints, the first what git uses.
	const fetch: string[] = [];
	const push: string[] = [];
	let rewrites = false;
	// `-z` prints `key\nvalue\0` for each value.
	const listing = git(root, [
		"config",
		"-z",
		"--get-regexp",
		`^(${key}(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof))$`,
	]);
	for (const entry of listing.split("\0")) {
		const at = entry.indexOf("\n");
		if (at < 0) continue;
		const [variable, value] = [entry.slice(0, at), entry.slice(at + 1)];
		if (variable.startsWith("url.")) rewrites = true;
		else if (variable.endsWith(".pushurl")) push.push(value);
		else fetch.push(value);
	}
	if (fetch.length === 0) return null;
	const configured = { fetch: fetch.at(-1)!, push: push.at(-1) ?? null };
	let used = rewrites ? null : { fetch: fetch[0], push: push[0] ?? fetch[0] };
	return {
		name,
		configured,
		used: () => (used ??= rewritten(root, name)),
	};
}

/** The URLs `git remote get-url [--push]` prints for `name`, from one `git remote -v`. */
function rewritten(root: string, name: string): { fetch: string; push: string } {
	const urls: { fetch?: string; push?: string } = {};
	// `<name>\t<url> (fetch|push)` for each URL of every remote, a partial clone's fetch followed by
	// ` [<filter>]`; get-url prints the first of each.
	for (const line of git(root, ["remote", "-v"]).split("\n")) {
		const match = /^([^\t]+)\t(.*) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(line);
		if (match !== null && match[1] === name) urls[match[3] as "fetch" | "push"] ??= match[2];
	}
	if (urls.fetch === undefined) throw new Error(`no ${name} remote`);
	return { fetch: urls.fetch, push: urls.push ?? urls.fetch };
}

/** Read `name` like `readRemote`, failing when there is no such remote. */
export function requireRemote(root: string, name: string): Remote {
	const remote = readRemote(root, name);
	if (remote === null) throw new Error(`no ${name} remote`);
	return remote;
}

/**
 * The URL `remote` fetches from, or pushes to with `push`, and the github.com
 * repository it names. The configured URL comes first, so a rewrite
 * (`insteadOf`) to another host still names GitHub; otherwise the rewritten one.
 */
export function remoteRepository(remote: Remote, push = false): { url: string; repository: Repository | null } {
	const configured = (push ? remote.configured.push : null) ?? remote.configured.fetch;
	const named = githubRepository(configured);
	if (named !== null) return { url: configured, repository: named };
	const url = push ? remote.used().push : remote.used().fetch;
	return { url, repository: githubRepository(url) };
}

/**
 * The github.com repository the checkout at `root`'s `origin` names, or null when it names none or git cannot read `root`.
 */
export function originRepository(root: string): Repository | null {
	try {
		const origin = readRemote(root, "origin");
		return origin === null ? null : remoteRepository(origin).repository;
	} catch (error) {
		if (error instanceof GitError) return null;
		throw error;
	}
}

/**
 * The github.com repository a remote URL names, or `null` for any other host:
 * HTTPS with or without credentials, `ssh://`, or the scp-like `user@github.com:` form.
 */
export function githubRepository(url: string): Repository | null {
	const match =
		/^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|(?:[^@/:]+@)?github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
			url,
		);
	return match ? { owner: match[1], repo: match[2] } : null;
}

let shared: { directory: string; cache: ResponseCache & { close?: () => void } } | undefined;
/** This process's one response cache, so its clients share one SQLite connection and indexed size counter. */
function responseCache(): ResponseCache {
	const directory = responseCacheDirectory();
	if (shared?.directory !== directory) {
		shared?.cache.close?.();
		shared = { directory, cache: diskResponseCache(directory) };
	}
	return shared.cache;
}

/**
 * The CLI's client dependencies: global `fetch`, a token from `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`,
 * `warn`, `quota`, which only a command whose job is to wait sets to `wait`, and the on-disk response cache.
 */
export function gitHubDependencies(
	warn: (message: string) => void,
	quota: GitHubDependencies["quota"] = "fail",
	isolation: Map<string, boolean> = new Map(),
): GitHubDependencies & { token: string } {
	return {
		isolation,
		fetch,
		now: Date.now,
		sleep,
		...gitHubToken(),
		warn,
		quota,
		cache: responseCache(),
	};
}

/** Resolve the writer's credential for a Git operation that needs the token itself. */
export async function gitHubWriteToken(deps: GitHubDependencies): Promise<string> {
	return typeof deps.token === "function" ? deps.token() : deps.token;
}

/**
 * Read-only GitHub client dependencies using an explicit read token (such as a GitHub App installation token),
 * sharing the CLI's on-disk ETag response cache without requiring a personal token.
 */
export function gitHubReadDependencies(
	readToken: GitHubReadDependencies["readToken"],
	warn: (message: string) => void,
	quota: GitHubReadDependencies["quota"] = "fail",
	options: Pick<
		GitHubReadDependencies,
		"isolation" | "cacheIdentity" | "credentialSource" | "invalidateToken" | "exhaustToken"
	> = {},
): GitHubReadDependencies {
	return {
		isolation: new Map(),
		fetch,
		now: Date.now,
		sleep,
		readToken,
		...options,
		warn,
		quota,
		cache: responseCache(),
	};
}

/** This host has no GitHub token to use. */
export class CredentialError extends Error {}

/** The caller's GitHub token, from `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`, and which of them held it. */
function gitHubToken(): { token: string; credentialSource: CredentialSource } {
	if (process.env.GH_TOKEN) return { token: process.env.GH_TOKEN, credentialSource: "env:GH_TOKEN" };
	if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, credentialSource: "env:GITHUB_TOKEN" };
	let token: string;
	try {
		token = execFileSync("gh", ["auth", "token", "--hostname", "github.com"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch (error) {
		throw new CredentialError(`set GH_TOKEN or GITHUB_TOKEN, or sign in with gh auth login (${ghFailure(error)})`, {
			cause: error,
		});
	}
	if (!token) throw new CredentialError("GitHub authentication returned an empty token");
	return { token, credentialSource: "gh_cli" };
}

/** Why `gh auth token` failed: that `gh` is missing, or the first line it wrote to stderr. */
function ghFailure(error: unknown): string {
	const { code, status, stderr } = error as { code?: unknown; status?: unknown; stderr?: unknown };
	if (code === "ENOENT") return "gh is not on PATH: ENOENT";
	const line = String(stderr ?? "")
		.split(/[\r\n]+/)
		.map((text) => text.replace(/\p{Cc}+/gu, " ").trim())
		.find((text) => text !== "");
	return `gh auth token: ${line?.slice(0, 200) ?? (typeof code === "string" ? code : `exit ${String(status)}`)}`;
}
