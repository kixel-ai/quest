// `quest init`: set a repository up for quests.

import type { Cli } from "./cli";

/** Register `quest init`. */
export function registerInit(cli: Cli): void {
	const { print, program, root } = cli;
	program
		.command("init")
		.description("Install skill stubs, a quest root, agent pointers, and the merge driver")
		.action(async () => {
			const { init } = await import("../quest/setup");
			for (const line of init(root())) print(line);
		});
}
