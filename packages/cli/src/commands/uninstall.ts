// `quest uninstall`: undo `quest init`.

import type { Cli } from "./cli";

/** Register `quest uninstall`. */
export function registerUninstall(cli: Cli): void {
	const { print, program, root } = cli;
	program
		.command("uninstall")
		.description("Remove Quest stubs, markers, and the merge driver installed by `quest init`")
		.action(async () => {
			const { uninstall } = await import("../quest/setup");
			for (const line of uninstall(root())) print(line);
		});
}
