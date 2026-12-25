// `quest mv`: move quests and rewrite the links to them.

import { type Cli, DOCS } from "./cli";

/** Register `quest mv`. */
export function registerMv(cli: Cli): void {
	const { forge, outcome, program, root, warn } = cli;
	program
		.command("mv")
		.summary("Move quests or epics and rewrite the links to them")
		.description(
			"Move quests or epic directories with git mv and rewrite every link to them under quest/. The last " +
				"path is the destination, as in git mv: an existing directory, or a single source's new name. It " +
				"checks every move first and changes nothing if one is refused, such as a milestone or a quest with " +
				"a claim branch or open PR.\n\n" +
				"Prints R for each move and M for each edited document, reports other mentions of the old paths on " +
				"stderr, and exits 1 if quest check fails on the staged result.\n\n" +
				`${DOCS}/quest-log.md#move-and-delete-quests`,
		)
		.argument(
			"<paths...>",
			"Quest files or epic directories, then the destination, as /quest/..., quest/..., or filesystem paths",
		)
		.action(async (paths: string[]) => {
			const { moveQuests } = await import("../quest/move");
			const { report } = await import("./tree");
			const { claimDependencies } = await forge();
			outcome.pending = moveQuests(root(), paths, claimDependencies()).then(report(cli), (error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return 1;
			});
		});
}
