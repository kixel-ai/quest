// `quest takeover`: continue a cleared contributor PR on a branch of your own.

import { type Cli, OWNERSHIP, PR_ARGUMENT } from "./cli";

/** Register `quest takeover`. */
export function registerTakeover(cli: Cli): void {
	const { forge, print, program, root, settle, warn } = cli;
	program
		.command("takeover")
		.summary("Continue a contributor's cleared PR in a draft PR of your own")
		.description(
			"Open a draft PR from a contributor's head on a branch of yours, in a new worktree under .worktrees/, and " +
				"print its URL and the worktree's path. It keeps their commits and description, but not their ## Waiting, " +
				"## Decisions, ## Models, or Supersedes: lines, so add your own Size: line. It adds a Supersedes: line so " +
				"landing it closes the original, which it links there and leaves open.\n\n" +
				"Refuses unless a writer commented `Maintainer decision: takeover` and the security pass on the PR's " +
				"exact head and body is clear or exempt, as quest status shows.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token on the original, released once the replacement is open")
		.option("--branch <name>", "Branch for the replacement (default: takeover/pr-<number>)")
		.option("--remote <name>", "Remote to fetch from and push to", "origin")
		.action(async (value: string, token: string | undefined, options: { branch?: string; remote: string }) => {
			const { takeover } = await import("../pr/takeover");
			const { noteBranch } = await import("../review/routing");
			const { forget } = await import("./landing");
			const { claimDependencies, located, record } = await forge();
			const work = located(value).then(({ pull, writes }) => {
				const branch = options.branch ?? `takeover/pr-${pull.number}`;
				return takeover(root(), pull, token ?? null, claimDependencies().github(), writes, {
					remote: options.remote,
					branch,
					taken: async ({ repositoryId, number, key }) => {
						noteBranch({ branch }, warn);
						await record({ repository: `${pull.owner}/${pull.repo}`, repositoryId, number, key });
					},
				});
			});
			settle(work, ({ url, path }) => {
				if (token !== undefined) forget(cli, token);
				print(url);
				print(path);
			});
		});
}
