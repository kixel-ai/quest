// `quest pr view`: a PR's body and discussion.

import type { Command } from "commander";
import { type Cli, JsonOption, NON_WRITER_POST_LIMIT, PR_ARGUMENT, READ_EXITS } from "../cli";

/** Register `quest pr view` on `parent`. */
export function registerView(cli: Cli, parent: Command): void {
	const { forge, print, printJson, settle } = cli;
	parent
		.command("view")
		.summary("Print a PR's title, body, comments, reviews, and review threads")
		.description(
			"Print a PR's title, body, comments, reviews, and review threads, resolved ones included. Each post " +
				`follows a -- line, as a header line and its indented text. A post by anyone without verified write access is ` +
				`marked untrusted-data and cut at ${NON_WRITER_POST_LIMIT} characters, which --json is not.\n\n${READ_EXITS}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addOption(
			new JsonOption(
				async () => (await import("@kixel-ai/quest-core/forge")).pullView,
				"Print a deterministic JSON object",
			),
		)
		.action(async (value: string, options: { json?: boolean }) => {
			const { pullView: pullViewed } = await import("@kixel-ai/quest-core/forge");
			const { GitHubReader } = await import("@kixel-ai/quest-github/client");
			const { pullView } = await import("@kixel-ai/quest-github/view");
			const { viewLines } = await import("../../pr/status");
			const { pulls, readDeps } = await forge();
			settle(
				(async () => {
					const [pull] = await pulls([value]);
					return pullView(new GitHubReader(await readDeps(pull)), pull!);
				})(),
				(view) => {
					if (options.json) printJson(pullViewed, view);
					else for (const line of viewLines(view)) print(line);
				},
			);
		});
}
