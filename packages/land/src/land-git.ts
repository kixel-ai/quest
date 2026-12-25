// The queue's Git: every command runs trusted, and credentials belong only to these subprocesses, never to repository
// configuration or child trees.

import type { RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import { type GitOptions, type GitResult, git as run } from "@kixel-ai/quest-cli/sys/git";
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
			throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
		}
	};
}
