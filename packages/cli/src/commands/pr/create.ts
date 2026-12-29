// `quest pr create`: open a PR from a pushed branch.

import { Refusal } from "@kixel-ai/quest-core/forge";
import type { Command } from "commander";
import { type Cli, UsageError, WRITE_EXITS } from "../cli";
import { bodyOptions, bodyText } from "./body";

/** Register `quest pr create` on `parent`. */
export function registerCreate(cli: Cli, parent: Command): void {
	const { forge, print, root, settle } = cli;
	bodyOptions(
		parent
			.command("create")
			.summary("Open a PR from a branch already pushed")
			.description(
				"Open a PR from a branch already pushed to the remote and print its URL. A fork's PR opens on its " +
					`upstream, as quest start finds it.\n\n${WRITE_EXITS}`,
			)
			.requiredOption("-t, --title <title>", "Title")
			.option("-B, --base <branch>", "Branch to merge into (default: the upstream's default branch)")
			.option("-H, --head <branch>", "Branch to merge from (default: the current branch)")
			.option("-d, --draft", "Open it as a draft")
			.option("--remote <name>", "Remote the branch was pushed to", "origin"),
	).action(
		async (options: {
			title: string;
			body?: string;
			bodyFile?: string;
			base?: string;
			head?: string;
			draft?: boolean;
			remote: string;
		}) => {
			const text = bodyText(options);
			if (text === null) throw new UsageError("pass --body or --body-file");
			const { checkBodyWrite } = await import("../../pr/body");
			checkBodyWrite(text);
			const { upstream } = await import("../../pr/claims");
			const { requireRemote } = await import("../../pr/github");
			const { closingCheck, currentBranch, landingCheck } = await import("../../pr/landed");
			const { issueReferences } = await import("@kixel-ai/quest-core/issues");
			const { gitHubWriteToken } = await import("../../pr/github");
			const { GitHubWrites } = await import("../../pr/writes");
			const { claimDependencies } = await forge();
			const branch = options.head ?? currentBranch(root(), "--head");
			settle(
				(async () => {
					const deps = claimDependencies();
					const up = await upstream(root(), requireRemote(root(), options.remote), deps);
					if (up.github === null) throw new Error(`${options.remote} is not on GitHub`);
					const { repository, head, defaultBranch } = up.github;
					const base = options.base ?? defaultBranch;
					const closing = issueReferences(text, `${repository.owner}/${repository.repo}`, true);
					if (closing.size) {
						const findings = await closingCheck(root())({
							remote: `https://github.com/${repository.owner}/${repository.repo}.git`,
							headRemote: `https://github.com/${head.owner}/${head.repo}.git`,
							base,
							branch,
							token: await gitHubWriteToken(deps.github()),
							repository: `${repository.owner}/${repository.repo}`,
							closing,
						});
						if (findings.length) throw new Refusal(findings.map((finding) => finding.message).join("\n"));
					}
					return new GitHubWrites(deps.github(), landingCheck(root())).open({
						repository,
						head,
						branch,
						base,
						title: options.title,
						body: text,
						draft: options.draft ?? false,
					});
				})(),
				(opened) => print(opened.url),
			);
		},
	);
}
