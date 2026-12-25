// `quest rm`: delete quests and drop the links to them.

import { type Cli, DOCS } from "./cli";

/** Register `quest rm`. */
export function registerRm(cli: Cli): void {
	const { forge, outcome, program, root, warn } = cli;
	program
		.command("rm")
		.summary("Delete a quest or epic and drop the links to it")
		.description(
			"Delete a quest, or an epic with -r, with git rm, dropping the list entries that link to it and " +
				"turning other links into plain text. A milestone goes only once it is empty and unclaimed. Files " +
				"that are not tracked quests stay, named on stderr.\n\n" +
				"Prints D for each deleted quest and M for each edited document, reports other mentions on stderr, " +
				"and exits 1 if quest check fails on the staged result.\n\n" +
				`${DOCS}/quest-log.md#move-and-delete-quests`,
		)
		.argument("<path>", "Quest file, or epic directory or README")
		.option("-r, --recursive", "Remove an epic with the quests under it")
		.action(async (path: string, options: { recursive?: boolean }) => {
			const { removeQuest } = await import("../quest/move");
			const { report } = await import("./tree");
			const { claimDependencies } = await forge();
			outcome.pending = removeQuest(root(), path, options.recursive ?? false, claimDependencies()).then(
				report(cli),
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});
}
