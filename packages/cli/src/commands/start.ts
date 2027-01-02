import { Refusal } from "@kixel-ai/quest-core/errors";
import { type Cli, DOCS } from "./cli";

/** Register `quest start`. */
export function registerStart(cli: Cli): void {
	const { print, program, root, settle, warn } = cli;

	program
		.command("start")
		.summary("Claim a ready quest with a draft PR, or abort that claim")
		.description(
			"Claim a ready quest: push an empty commit on the upstream default branch to the quest's branch (its " +
				"path without .md), open a draft PR from it, and print the PR's URL. Off GitHub it only pushes, and " +
				"prints the branch.\n\n" +
				"A checkout on the default branch stays there, and a second line prints the worktree to work in, new " +
				"under .worktrees/ unless one has the branch. Set QUEST_WORKTREES_DIR, or worktreesDir in " +
				"$XDG_CONFIG_HOME/quest/config.json, to use a validated external root instead. Any other checkout switches to the claim, keeping " +
				"uncommitted changes and leaving unlanded commits in place; when another worktree has the branch, " +
				"the second line prints that one.\n\n" +
				"Readiness comes from the upstream default branch, not the checkout. It refuses a quest that is " +
				"blocked, waiting, or held by a branch or open PR, and a branch name git cannot create beside " +
				"another; the refusal names what is in the way. It also refuses a quest whose ## Hosts, or an epic's above " +
				"it, this host does not meet. A quest quest pr park parked starts from its kept commits. A fork claims on the project it forked when that " +
				"keeps quests, pushing to itself and opening the PR upstream.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when done, 3 when refused, 2 for invalid " +
				"arguments, and 1 for other failures.\n\n" +
				`${DOCS}/quest-log.md#claim-a-quest`,
		)
		.argument("<quest>", "Quest to claim, as /quest/..., quest/..., or a filesystem path")
		.option(
			"--abort",
			"Give up the claim instead: delete the remote branch and close its PR while no work is on it; keeps any local branch and worktree",
		)
		.option(
			"--cleared",
			"Claim a waiting quest once you verified every outside wait on it and its epics cleared; Maintainer items still refuse",
		)
		.option("--force", "Claim it even though this host does not meet its ## Hosts")
		.option("--remote <name>", "Remote to push the claim to", "origin")
		.option(
			"--base <branch>",
			"Upstream branch to build the claim on and open its PR against, instead of the default branch",
		)
		.action(
			async (
				path: string,
				options: { abort?: boolean; cleared?: boolean; force?: boolean; remote: string; base?: string },
			) => {
				const { claimDependencies, record } = await cli.forge();
				const { hostMismatch, treeIndex } = await import("@kixel-ai/quest-core/doc");
				const { blockers } = await import("@kixel-ai/quest-core/ready");
				const { onMaintainer, standingWaits } = await import("@kixel-ai/quest-core/waiting");
				const { localHost } = await import("../ci/probe");
				const { target } = await import("../pr/claims");
				const { parsePull } = await import("../pr/github");
				const { abortQuest, notUpstream, startQuest } = await import("../pr/start");
				const { load } = await import("../quest/tree");
				const { noteBranch } = await import("../review/routing");
				const { treeHelpers, today } = await import("./tree");
				const { explain, find, locate, validate } = treeHelpers(cli);

				const onto = options.base ?? null;
				const deps = claimDependencies();
				if (options.abort) {
					settle(
						(async () => {
							// A backport quest may be missing from a checkout on the release branch; the default branch names it.
							const at = await target(root(), options.remote, deps);
							const doc = locate(at.tree.docs, path) ?? find(load(root()), path);
							return abortQuest(root(), doc.path, options.remote, deps, onto);
						})(),
						(released) => {
							if (released.deleted) print(`deleted ${released.branch} on ${released.remote}`);
							for (const url of released.closed) print(`closed ${url}`);
							if (released.localBranch && released.worktree !== null) {
								print(
									`kept local branch ${released.branch} in ${released.worktree} (stays for reuse or manual cleanup)`,
								);
							} else if (released.localBranch) {
								print(`kept local branch ${released.branch} (stays for reuse or manual cleanup)`);
							} else if (released.worktree !== null) {
								print(
									`kept local worktree ${released.worktree} on ${released.branch} (stays for reuse or manual cleanup)`,
								);
							}
						},
					);
					return;
				}
				settle(
					(async () => {
						// Readiness comes from the upstream default branch the claim builds on, not the checkout.
						const at = await target(root(), options.remote, deps, onto);
						const doc = locate(at.tree.docs, path);
						if (doc === null) throw notUpstream(find(load(root()), path).path);
						// A malformed tree can hide a blocker, as a misspelled `## Required` does.
						validate(at.tree);
						if (blockers(at.tree.docs, doc, today()).length > 0) {
							explain(at.tree.docs, doc, path);
							return 3;
						}
						// `--cleared` vouches only for outside parties' waits; a Maintainer item is settled on the default branch.
						const index = treeIndex(at.tree.docs);
						const held = standingWaits(index, doc);
						if (held.length > 0 && !(options.cleared && held.every((wait) => !onMaintainer(wait)))) {
							explain(at.tree.docs, doc, path);
							return 3;
						}
						const mismatch = options.force ? null : hostMismatch(index, doc, localHost(process.env));
						if (mismatch !== null)
							throw new Refusal(
								`${doc.path} cannot start here: this host ${mismatch}; start it on a host that does, or pass --force`,
							);
						return startQuest(root(), at, doc.path, doc.title?.text ?? doc.path, deps, async (claim) => {
							noteBranch({ branch: claim.branch }, warn);
							if (claim.repositoryId === null || claim.url === null) return;
							const { owner, repo, number } = parsePull(claim.url)!;
							await record({
								repository: `${owner}/${repo}`,
								repositoryId: claim.repositoryId,
								number,
								key: claim.first,
							});
						});
					})(),
					(started) => {
						if (typeof started === "number") return started;
						print(started.url ?? started.branch);
						if (started.worktree !== null) print(started.worktree);
					},
				);
			},
		);
}
