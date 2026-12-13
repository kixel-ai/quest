// Trusted publication. Generators never receive this repository or state.
import { gitAuthentication } from "@kixel-ai/quest-core/github/git-auth";
import type { GitHub } from "@kixel-ai/quest-core/github/client";
import { git, type RemoteRead, tryGit } from "../../cli/src/land";

/** What `push` sends where, and the credential it sends it with. */
export interface Push {
	remote: string;
	/** The commit `to` builds on, for whether the push changes workflows. */
	from: string;
	to: string;
	ref: string;
	/** What `ref` must be before the push, `from` when absent; empty when it must not exist yet. */
	lease?: string;
	token: (workflows: boolean) => Promise<string>;
}

/**
 * Fresh tokens go only to git over HTTPS, with no inherited credential helper or global config. GitHub
 * intermittently answers a push to a repository the token reaches with "Repository not found", so that
 * is retried as `github` retries a failed request; any other refusal returns at once. A fork the App's
 * token cannot reach answers the same lasting 404, and so reaches its caller's fallback only after the
 * retries, about 15 seconds later.
 */
export async function push(github: GitHub, root: string, { remote, from, to, ref, lease = from, token }: Push) {
	// A push that replaces another head than the one it builds on can change workflows relative to either.
	const workflows = [...new Set([from, lease])].some(
		(old) => old !== "" && git(root, ["diff", "--name-only", old, to, "--", ".github/workflows"]) !== "",
	);
	return github.retry(
		async () =>
			tryGit(root, ["push", "--quiet", remote, `${to}:${ref}`, `--force-with-lease=${ref}:${lease}`], {
				env: gitAuthentication(await token(workflows)),
			}),
		(result) =>
			result.status !== 0 && /^remote: Repository not found\.\s*$/m.test(result.stderr)
				? `pushing ${ref} to ${remote}: GitHub answered Repository not found`
				: undefined,
	);
}
export async function remoteHead(root: string, remote: string, ref: string, read: RemoteRead): Promise<string | null> {
	return (
		(await read(root, ["ls-remote", remote, ref]))
			.split("\n")
			.find((line) => line.endsWith(`\t${ref}`))
			?.split("\t")[0] ?? null
	);
}
