import { type Cli, OWNERSHIP, PR_ARGUMENT, TOKEN } from "./cli";

/** Register `quest takeover`. */
export function registerTakeover(cli: Cli): void {
	const { print, program, root, settle, warn } = cli;
	program
		.command("takeover")
		.summary("Continue a contributor's cleared PR in a draft PR of your own")
		.description(
			"Open a draft PR from a contributor's head on a branch of yours, in a new worktree under .worktrees/ by default. " +
				"Set QUEST_WORKTREES_DIR, or worktreesDir in $XDG_CONFIG_HOME/quest/config.json, to use a validated external root, and " +
				"print its URL and the worktree's path. It keeps their commits and description, but not their ## Waiting, " +
				"## Decisions, ## Models, or Supersedes: lines, so add your own Size: line. It adds a Supersedes: line so " +
				"landing it closes the original, which it links there and leaves open.\n\n" +
				"Refuses unless a writer commented `Maintainer decision: takeover` and the security pass on the PR's " +
				"exact head and body is clear or exempt, as quest pr status shows.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.option("--branch <name>", "Branch for the replacement (default: takeover/pr-<number>)")
		.option("--remote <name>", "Remote to fetch from and push to", "origin")
		.action(async (value: string, options: { token?: string; branch?: string; remote: string }) => {
			const { claimDependencies, located, record } = await cli.forge();
			const { takeover } = await import("../pr/takeover");
			const { noteBranch } = await import("../review/routing");
			const { holdOf, forget } = await import("./pr/ownership");

			const work = located(value).then(async ({ pull, writes }) => {
				const own = holdOf(pull, options.token);
				const branch = options.branch ?? `takeover/pr-${pull.number}`;
				const claims = claimDependencies();
				return takeover(
					root(),
					pull,
					own.token,
					claims.github(),
					writes,
					{
						remote: options.remote,
						branch,
						released: () => {
							if (own.token !== null) forget(cli, own.record, own.token);
						},
						taken: async ({ repositoryId, number, key }) => {
							noteBranch({ branch }, warn);
							await record({ repository: `${pull.owner}/${pull.repo}`, repositoryId, number, key });
						},
					},
					await claims.reader(pull),
				);
			});
			settle(work, ({ url, path }) => {
				print(url);
				print(path);
			});
		});
}
