// The clients a command reads and writes GitHub with. An action loads it through `cli.forge()`, so a command that needs
// no GitHub starts without it.

import { setTimeout as sleep } from "node:timers/promises";
import type { PullRequest, Repository } from "@kixel-ai/quest-core/forge";
import {
	type GitHubDependencies,
	GitHubRateLimitError,
	type GitHubReadDependencies,
	GitHubReader,
	object,
	reading,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import { baseMergeReaches, tokenFetch } from "../pr/base-merge";
import { type ClaimDependencies, resolvePulls } from "../pr/claims";
import { gitHubDependencies, gitHubReadDependencies } from "../pr/github";
import { holdEnds, recordHold, type TakenHold } from "../pr/hold-owners";
import { landingCheck } from "../pr/landed";
import { type ReadCredential, readTokenResolver } from "../pr/read-token";
import { GitHubWrites } from "../pr/writes";

/** What the clients take from the command line they serve. */
interface Host {
	postingDeps: { env: NodeJS.ProcessEnv; fetch: typeof globalThis.fetch; now(): number };
	root(): string;
	warn(line: string): void;
}

/** Read the caller's push permission from personal REST, keeping viewer-dependent checks off GraphQL. */
async function personalCanLabel(deps: GitHubDependencies, repository: Repository): Promise<boolean | null> {
	try {
		const row = object(await (await new GitHubReader(reading(deps)).request(repositoryPath(repository))).json());
		const permissions = row.permissions;
		if (permissions == null || typeof permissions !== "object") return null;
		const values = object(permissions);
		return ["push", "triage", "maintain", "admin"].some((name) => values[name] === true);
	} catch (error) {
		if (error instanceof GitHubRateLimitError) return null;
		throw error;
	}
}

/** The clients of one command line, sharing its tokens and lookups. */
export type Forge = ReturnType<typeof createForge>;

/** The clients for the command line `host` is. */
export function createForge({ postingDeps, root, warn }: Host) {
	const isolation = new Map<string, boolean>();
	let shared: ReturnType<typeof gitHubDependencies> | undefined;
	const github = (quota: GitHubDependencies["quota"] = "fail") => {
		shared ??= gitHubDependencies(warn, "fail", isolation);
		return { ...shared, quota };
	};
	const readTokens = readTokenResolver({ ...postingDeps, warn });
	let knownViewer: string | undefined;
	let personalViewerPromise: Promise<string> | undefined;
	const personalViewer = (quota: GitHubDependencies["quota"] = "fail", signal?: AbortSignal) => {
		if (knownViewer !== undefined) return Promise.resolve(knownViewer);
		if (quota === "fail" && signal === undefined && personalViewerPromise !== undefined) return personalViewerPromise;
		const read = new GitHubReader(reading(cancellable(github(quota), signal)))
			.request("/user")
			.then(async (response) => string(object(await response.json()).login))
			.then((login) => {
				knownViewer = login;
				return login;
			});
		if (quota === "fail" && signal === undefined) {
			personalViewerPromise = read;
			read.catch(() => {
				if (personalViewerPromise === read) personalViewerPromise = undefined;
			});
		}
		return read;
	};
	const mergesRead = (token: Parameters<typeof tokenFetch>[1]) => baseMergeReaches(root(), tokenFetch(root(), token));
	/** The person's own token, checking merges of the base in this checkout. */
	const personal = (quota?: GitHubDependencies["quota"], signal?: AbortSignal): GitHubDependencies => ({
		...cancellable(github(quota), signal),
		baseMergeReaches: mergesRead(github().token),
		holdEnds: ends,
		viewer: () => personalViewer(quota, signal),
		viewerCanLabel: (repository) => personalCanLabel(cancellable(github(quota), signal), repository),
	});
	const scoped = (
		repository: Repository,
		initial: ReadCredential | null,
		quota: GitHubDependencies["quota"] = "fail",
		signal?: AbortSignal,
	): GitHubReadDependencies => {
		let current: ReadCredential | null = initial;
		let rejected: string | undefined;
		const rejectedTokens = new Set<string>();
		const exhaustedUntil = new Map<string, number>();
		// A request may fail after a later one moved to another token, so each token keeps its source.
		const sources = new Map<string, ReadCredential["source"]>(initial ? [[initial.token, initial.source]] : []);
		const isUnavailable = (token: string): boolean => {
			if (rejectedTokens.has(token)) return true;
			const until = exhaustedUntil.get(token);
			if (until === undefined) return false;
			if (Date.now() < until) return true;
			exhaustedUntil.delete(token);
			return false;
		};
		const readToken = async () => {
			const refreshed = await readTokens.resolve(repository);
			if (refreshed !== null && !isUnavailable(refreshed.token)) {
				if (refreshed.viewer !== undefined) knownViewer = refreshed.viewer;
				current = refreshed;
				sources.set(current.token, current.source);
				return current.token;
			}
			// Keep an unexpired App token during a brief outage; once rejected, exhausted, or near expiry, fall back.
			if (
				current !== null &&
				!isUnavailable(current.token) &&
				(current.expiresAt === undefined || Date.now() < Date.parse(current.expiresAt) - 60_000)
			)
				return current.token;
			if (initial?.source === "direct_read_token") return (refreshed ?? current)!.token;
			try {
				const fallback = github(quota).token;
				if (!isUnavailable(fallback)) return fallback;
			} catch (error) {
				// Preserve CredentialError on 401 rotation or when no App token exists yet; let a rate-limit error stand otherwise.
				if (rejected !== undefined || current === null) throw error;
			}
			return current?.token ?? github(quota).token;
		};
		const invalidateToken = (token: string) => {
			rejectedTokens.add(token);
			// The personal token has no cached copy to evict.
			if (!sources.has(token)) return;
			rejected = token;
			readTokens.invalidate(repository, token);
		};
		const exhaustToken = (token: string, info: { resource: string; resetAt: number | undefined }) => {
			const now = Date.now();
			const until =
				info.resetAt !== undefined && Number.isFinite(info.resetAt) && info.resetAt > now
					? Math.min(info.resetAt, now + 65 * 60_000)
					: now + 60_000;
			exhaustedUntil.set(token, Math.max(exhaustedUntil.get(token) ?? 0, until));
			if (!sources.has(token)) return;
			readTokens.exhaust(repository, token, info.resetAt);
		};
		return cancellable(
			{
				...gitHubReadDependencies(readToken, warn, quota, {
					isolation,
					cacheIdentity: initial?.cacheIdentity,
					credentialSource: (token) => sources.get(token) ?? shared?.credentialSource,
					// A token the user set explicitly fails by name rather than giving way to another on 401.
					...(initial?.source !== "direct_read_token" && { invalidateToken }),
					exhaustToken,
				}),
				baseMergeReaches: mergesRead(readToken),
				holdEnds: ends,
				viewer: async () => current?.viewer ?? personalViewer(quota, signal),
				viewerCanLabel: (repository) => personalCanLabel(cancellable(github(quota), signal), repository),
			},
			signal,
		);
	};
	/** What reads `repository`, or several without one: its App read token when there is one, else the person's own. */
	const readDeps = async (
		repository: Repository | undefined,
		quota?: GitHubDependencies["quota"],
		signal?: AbortSignal,
	): Promise<GitHubReadDependencies> => {
		const credential = repository === undefined ? null : await readTokens.resolve(repository);
		if (repository === undefined) return reading(personal(quota, signal));
		if (credential === null) {
			// A long wait started while the broker pool is temporarily rate-limited re-checks it once the backoff clears.
			return quota === "wait" ? scoped(repository, null, quota, signal) : reading(personal(quota, signal));
		}
		if (credential.viewer !== undefined) knownViewer = credential.viewer;
		return scoped(repository, credential, quota, signal);
	};
	const ends = holdEnds(postingDeps, personalViewer);
	/** Record this session as the hold's owner. The hold stands whatever goes wrong. */
	const record = async (hold: TakenHold, options?: { handOff: boolean }): Promise<void> => {
		try {
			await recordHold(hold, postingDeps, options);
		} catch (error) {
			warn(`cannot record who holds the PR: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	/** `deps` with its waits and requests ended by `signal`, so an interrupt stops a lookup backing off at once. */
	const cancellable = <D extends { fetch: typeof fetch; sleep(milliseconds: number): Promise<unknown> }>(
		deps: D,
		signal: AbortSignal | undefined,
	): D =>
		signal === undefined
			? deps
			: {
					...deps,
					fetch: ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
						deps.fetch(input, {
							...init,
							signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
						})) as typeof fetch,
					sleep: (milliseconds: number) => sleep(milliseconds, undefined, { signal }),
				};
	const claimDependencies = (signal?: AbortSignal): ClaimDependencies => ({
		github: () => personal("fail", signal),
		reader: async (repository) => new GitHubReader(await readDeps(repository, "fail", signal)),
		warn,
	});
	/** The PRs `values` name. */
	const pulls = (values: string[]): Promise<PullRequest[]> =>
		resolvePulls(root(), values, async (repository) => new GitHubReader(await readDeps(repository)));
	/** The PR `value` names, with what writes to it. */
	const located = async (value: string): Promise<{ pull: PullRequest; writes: GitHubWrites }> => {
		const [pull] = await pulls([value]);
		return {
			pull: pull!,
			writes: new GitHubWrites(
				personal(),
				landingCheck(root()),
				async (repository) => new GitHubReader(await readDeps(repository)),
			),
		};
	};

	return { github, readDeps, pulls, ends, record, claimDependencies, located };
}
