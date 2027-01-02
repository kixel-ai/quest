// The queue's Git: every command runs trusted, and credentials belong only to these subprocesses, never to repository
// configuration or child trees.

import type { RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import { type GitOptions, type GitResult, gitAsync, git as run, unreachable } from "@kixel-ai/quest-cli/sys/git";
import { commitReader, loadQuestManifest } from "@kixel-ai/quest-core/manifest-parse";
import { MANIFEST_FILE } from "@kixel-ai/quest-core/manifest-types";
import { GitHubOutage } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";

type TrustedOptions = Pick<GitOptions, "input" | "env">;

/** Run trusted Git, failing loudly. The queue takes Git only from here, so no call can forget to be trusted. */
export function git(root: string, args: string[], options: TrustedOptions = {}): string {
	return run(root, args, { ...options, trusted: true });
}

/** Run trusted Git, returning its status and output. */
export function tryGit(root: string, args: string[], options: TrustedOptions = {}): GitResult {
	return run(root, args, { ...options, trusted: true, allowFailure: true });
}

/** An error saying `text`, a {@link GitHubOutage} when `result` failed for GitHub or the network. */
export const gitFailure = (text: string, result: GitResult): Error =>
	unreachable(result) ? new GitHubOutage(text) : new Error(text);

/** Each stage of each conflicted path in the index of `dir`. */
export function unmerged(dir: string): { mode: string; oid: string; stage: string; path: string }[] {
	return git(dir, ["ls-files", "--unmerged", "-z"])
		.split("\0")
		.filter(Boolean)
		.map((line) => {
			const [mode, oid, stage] = line.slice(0, line.indexOf("\t")).split(" ");
			return { mode: mode!, oid: oid!, stage: stage!, path: line.slice(line.indexOf("\t") + 1) };
		});
}

/** One conflict git reports merging two commits. */
interface MergeConflict {
	/** Git's stable name for its kind, such as `CONFLICT (modify/delete)`. */
	type: string;
	paths: string[];
	/** Whether the index holds one of its paths as conflicted, which a directory rename split's does not. */
	listed: boolean;
}

/** Every conflict git reports merging `theirs` into `ours`, without a merge driver the repository does not configure. */
export function mergeConflicts(root: string, ours: string, theirs: string): MergeConflict[] {
	const plain = tryGit(root, ["merge-tree", "--write-tree", "--name-only", "-z", ours, theirs]);
	if (plain.status !== 0 && plain.status !== 1) throw new Error(`git merge-tree failed: ${plain.stderr.trim()}`);
	const fields = plain.stdout.split("\0");
	if (!/^[a-f0-9]{40}$/.test(fields[0]!)) throw new Error("invalid protected merge tree");
	// The conflicted files end at an empty field, which opens the messages.
	let at = fields.indexOf("", 1);
	if (at < 0) throw new Error("invalid protected merge output");
	const files = new Set(fields.slice(1, at));
	const conflicts: MergeConflict[] = [];
	// Each message is its path count, those paths, its type, and its text.
	for (at++; at < fields.length && fields[at] !== ""; ) {
		const count = Number(fields[at]);
		if (!Number.isSafeInteger(count) || count < 0 || at + count + 2 >= fields.length)
			throw new Error("invalid protected merge message");
		const paths = fields.slice(at + 1, at + 1 + count);
		const type = fields[at + 1 + count]!;
		if (type.startsWith("CONFLICT")) conflicts.push({ type, paths, listed: paths.some((path) => files.has(path)) });
		at += count + 3;
	}
	return conflicts;
}

/** Mints an installation token, with `workflows: write` when asked. A caching one forgets a token GitHub refused. */
export type PushToken = ((workflows: boolean) => Promise<string>) & { invalidate?: (rejected: string) => void };

/**
 * Whether GitHub refused the credential itself, which another token may pass. Git answers a 401 by asking for a
 * username, which it cannot without a prompt.
 */
const refusedToken = ({ status, stderr }: GitResult): boolean =>
	status !== 0 &&
	/authentication failed|could not read (?:username|password)|HTTP (?:401|403)|requested URL returned error: (?:401|403)|invalid username or (?:password|token)/i.test(
		stderr,
	);

/** One installation token, minted when first needed and again ten minutes before GitHub's hour ends. */
export function cachedToken(mint: () => Promise<string>, now = Date.now) {
	let cached: { token: Promise<string>; value?: string; until: number } | undefined;
	return {
		/** The current token; callers asking at once share one mint, and a failed mint is not kept. */
		token(): Promise<string> {
			if (cached && now() < cached.until) return cached.token;
			const minting: NonNullable<typeof cached> = { token: mint(), until: now() + 50 * 60_000 };
			cached = minting;
			minting.token.then(
				(value) => {
					minting.value = value;
				},
				() => {
					if (cached === minting) cached = undefined;
				},
			);
			return minting.token;
		},
		/** Forget `rejected`, unless another caller has already replaced it. */
		invalidate(rejected: string): void {
			if (cached?.value === rejected) cached = undefined;
		},
	};
}

/** The tokens every push shares, one for each `workflows` grant. */
export function pushTokens(mint: (workflows: boolean) => Promise<string>, now = Date.now): PushToken {
	const plain = cachedToken(() => mint(false), now);
	const workflow = cachedToken(() => mint(true), now);
	return Object.assign((workflows: boolean) => (workflows ? workflow : plain).token(), {
		invalidate: (rejected: string) => {
			plain.invalidate(rejected);
			workflow.invalidate(rejected);
		},
	});
}

/** Run `git push` with `args` under `token`, once more with a new token when GitHub refuses a cached one. */
export async function authenticatedPush(
	root: string,
	args: string[],
	token: PushToken,
	workflows: boolean,
	signal?: AbortSignal,
	beforePush?: () => Promise<void>,
): Promise<GitResult> {
	for (let attempt = 0; ; attempt++) {
		signal?.throwIfAborted();
		const credential = await token(workflows);
		// Minting and a refused credential can both outlast the inputs of a prepared push.
		if (beforePush) await beforePush();
		const result = await gitAsync(root, ["push", "--quiet", ...args], {
			env: gitAuthentication(credential),
			signal,
			trusted: true,
		});
		if (attempt > 0 || !token.invalidate || !refusedToken(result)) return result;
		token.invalidate(credential);
	}
}

/** Refresh before expiry, and retry an authentication refusal once with a newly minted token. */
export function authenticatedRead(mint: () => Promise<string>, now = Date.now, signal?: AbortSignal): RemoteRead {
	const cached = cachedToken(mint, now);
	return async (root, args) => {
		if (!(["fetch", "ls-remote"].includes(args[0]) && args.some((arg) => arg.startsWith("https://github.com/"))))
			throw new Error("authenticated reads require a GitHub HTTPS fetch or ls-remote");
		for (let attempt = 0; ; attempt++) {
			signal?.throwIfAborted();
			const token = await cached.token();
			// Only the watcher's tracked background gc may start maintenance.
			const command = args[0] === "fetch" ? ["fetch", "--no-auto-maintenance", ...args.slice(1)] : args;
			const result = await gitAsync(root, command, { trusted: true, env: gitAuthentication(token), signal });
			if (result.status === 0) return result.stdout.trim();
			if (attempt === 0 && refusedToken(result)) {
				cached.invalidate(token);
				continue;
			}
			// Git errors can include the remote URL, but the token exists only in the environment above.
			throw gitFailure(`git ${args.join(" ")} failed: ${result.stderr.trim()}`, result);
		}
	};
}

/** Fetch `refs` from `remote` into `root` without tags. */
export async function fetchRefs(root: string, remote: string, read: RemoteRead, ...refs: string[]): Promise<void> {
	await read(root, ["fetch", "--quiet", "--no-tags", remote, ...refs]);
}

/** Fetch `sha` from `remote` into `root` unless `root` already holds the commit. */
export async function ensureCommit(root: string, remote: string, sha: string, read: RemoteRead): Promise<void> {
	if (tryGit(root, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0) await fetchRefs(root, remote, read, sha);
}

/** Load and parse `quest.toml` at `commit`, or return null when the commit has none. */
export function loadManifestAt(root: string, commit: string) {
	if (tryGit(root, ["cat-file", "-e", `${commit}:${MANIFEST_FILE}`]).status !== 0) return null;
	return loadQuestManifest(commitReader((args) => git(root, args), commit));
}

/**
 * Keep the fetched `sha` of `base` under a local ref, so the next fetch of a bare SHA offers GitHub what this repository
 * already holds and downloads only what changed.
 */
export function pinBase(root: string, base: string, sha: string): void {
	const ref = `refs/quest/base/${base}`;
	if (tryGit(root, ["rev-parse", "--verify", "--quiet", ref]).stdout.trim() === sha) return;
	git(root, ["update-ref", ref, sha]);
}

/** One foreground-mode auto-gc beside full passes. Neither fetch nor gc may detach maintenance. */
export class Maintenance {
	running?: Promise<void>;

	start(root: string, stop: AbortSignal, warn: (line: string) => void): void {
		if (stop.aborted || this.running) return;
		this.running = gitAsync(root, ["-c", "gc.autoDetach=false", "gc", "--auto", "--quiet"], {
			trusted: true,
			signal: stop,
		})
			.then((result) => {
				if (result.status !== 0) throw new Error(result.stderr.trim());
			})
			.catch((error: unknown) => {
				if (!(stop.aborted && error instanceof Error && error.name === "AbortError"))
					warn(`quest land: gc failed: ${String(error)}`);
			})
			.finally(() => {
				this.running = undefined;
			});
	}
}
