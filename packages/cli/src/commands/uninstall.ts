// `quest uninstall`: undo `quest init`.

import { type Cli, DOCS } from "./cli";

/** Register `quest uninstall`. */
export function registerUninstall(cli: Cli): void {
	const { print, program, root } = cli;
	program
		.command("uninstall")
		.summary("Remove Quest stubs, markers, and the merge driver installed by `quest init`")
		.description(
			"Remove what quest init installed in the repository at --root: the skill stubs nobody edited, the agent " +
				"pointer lines, the .gitattributes line, and the merge driver. It never deletes the quest/ tree, the quest " +
				"binary, or the agent hooks, which quest setup --remove takes out.\n\n" +
				"Prints each path it changed, one per line, and nothing when none is left.\n\n" +
				"Exits 0 when done, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/getting-started.md#update-or-remove-it`,
		)
		.action(async () => {
			const { uninstall } = await import("../quest/setup");
			for (const line of uninstall(root())) print(line);
		});
}
