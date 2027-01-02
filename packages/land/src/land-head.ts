// Trusted publication. Generators never receive this repository or state.

import type { RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import { type GitResult, unreachable } from "@kixel-ai/quest-cli/sys/git";
import type { GitHub } from "@kixel-ai/quest-github/client";
import { authenticatedPush, git, gitFailure, type PushToken } from "./land-git";

/** What `push` sends where, and the credential it sends it with. */
interface Push {
	remote: string;
	/** The commit `to` builds on, for whether the push changes workflows. */
	from: string;
	to: string;
	ref: string;
	/** What `ref` must be before the push, `from` when absent; empty when it must not exist yet. */
	lease?: string;
	/** Whether the push needs `workflows: write` whatever `from` and `lease` say. */
	workflows?: boolean;
	token: PushToken;
	beforePush?: () => Promise<void>;
}

/**
 * Tokens go only to git over HTTPS, with no inherited credential helper or global config. GitHub
 * intermittently answers a push to a repository the token reaches with "Repository not found", so that
 * is retried as `github` retries a failed request; any other refusal returns at once. A fork the App's
 * token cannot reach answers the same lasting 404, and so reaches its caller's fallback only after the
 * retries, about 15 seconds later.
 */
export async function push(
	github: GitHub,
	root: string,
	{ remote, from, to, ref, lease = from, workflows = false, token, beforePush }: Push,
): Promise<GitResult> {
	// A push that replaces another head than the one it builds on can change workflows relative to either.
	const grant =
		workflows ||
		[...new Set([from, lease])].some(
			(old) => old !== "" && git(root, ["diff", "--name-only", old, to, "--", ".github/workflows"]) !== "",
		);
	return github.retry(
		() =>
			authenticatedPush(
				root,
				[remote, `${to}:${ref}`, `--force-with-lease=${ref}:${lease}`],
				token,
				grant,
				github.deps.signal,
				beforePush,
			),
		(result) =>
			result.status !== 0 && /^remote: Repository not found\.\s*$/m.test(result.stderr)
				? `pushing ${ref} to ${remote}: GitHub answered Repository not found`
				: undefined,
	);
}

/**
 * Whether GitHub refused a push for good, by a branch rule or a missing permission, as its answer says. A server error,
 * a lost lease, a ref it could not lock, or a repository it did not find may pass on the next try.
 */
export const pushForbidden = (result: GitResult): boolean =>
	!unreachable(result) &&
	/\[remote rejected\].*\((?:.*\bdeclined\b.*|refusing to allow .*)\)|^remote: Permission to \S+ denied to /m.test(
		result.stderr,
	);

export async function remoteHead(root: string, remote: string, ref: string, read: RemoteRead): Promise<string | null> {
	return (
		(await read(root, ["ls-remote", remote, ref]))
			.split("\n")
			.find((line) => line.endsWith(`\t${ref}`))
			?.split("\t")[0] ?? null
	);
}

/** Delete `ref` from `remote`, leased on `sha` so a push since is never lost. */
export async function deleteRef(
	root: string,
	remote: string,
	ref: string,
	sha: string,
	token: PushToken,
	signal?: AbortSignal,
): Promise<void> {
	const deleted = await authenticatedPush(
		root,
		[remote, `:${ref}`, `--force-with-lease=${ref}:${sha}`],
		token,
		false,
		signal,
	);
	if (deleted.status !== 0) throw gitFailure(`deleting ${ref} failed: ${deleted.stderr.trim()}`, deleted);
}
