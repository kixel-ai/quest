// The queue's Git: every command runs trusted, and credentials belong only to these subprocesses, never to repository
// configuration or child trees.

import { GitHubOutage } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";
import type { RemoteRead } from "@kixel-ai/quest-local/pr/land";
import { type GitOptions, type GitResult, git as run } from "@kixel-ai/quest-local/sys/git";

type TrustedOptions = Pick<GitOptions, "input" | "env">;

/** Run trusted Git, failing loudly. The queue takes Git only from here, so no call can forget to be trusted. */
export function git(root: string, args: string[], options: TrustedOptions = {}): string {
	return run(root, args, { ...options, trusted: true });
}

/** Run trusted Git, returning its status and output. */
export function tryGit(root: string, args: string[], options: TrustedOptions = {}): GitResult {
	return run(root, args, { ...options, trusted: true, allowFailure: true });
}

/**
 * Whether Git failed to reach GitHub, or was failed by it, rather than being refused.
 */
export const unreachable = ({ stderr }: GitResult): boolean =>
	/Internal Server Error|returned error: (?:429|5\d\d)|HTTP (?:429|5\d\d)|Could not resolve host|Failed to connect|Couldn't connect|Connection (?:reset|refused|timed out|was reset)|Operation timed out|unexpected disconnect|early EOF|RPC failed|remote end hung up/i.test(
		stderr,
	);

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

/** Refresh before expiry, and retry an authentication refusal once with a newly minted token. */
export function authenticatedRead(mint: () => Promise<string>, now = Date.now): RemoteRead {
	let cached: { token: string; until: number } | undefined;
	return async (root, args) => {
		if (!(["fetch", "ls-remote"].includes(args[0]) && args.some((arg) => arg.startsWith("https://github.com/"))))
			throw new Error("authenticated reads require a GitHub HTTPS fetch or ls-remote");
		for (let attempt = 0; ; attempt++) {
			if (!cached || now() >= cached.until) cached = { token: await mint(), until: now() + 50 * 60_000 };
			const result = tryGit(root, args, { env: gitAuthentication(cached.token) });
			if (result.status === 0) return result.stdout.trim();
			if (
				attempt === 0 &&
				/authentication failed|HTTP (?:401|403)|requested URL returned error: (?:401|403)|invalid username or (?:password|token)/i.test(
					result.stderr,
				)
			) {
				cached = undefined;
				continue;
			}
			// Git errors can include the remote URL, but the token exists only in the environment above.
			throw gitFailure(`git ${args.join(" ")} failed: ${result.stderr.trim()}`, result);
		}
	};
}
