// `quest init`: set a repository up for quests.

import { type Cli, DOCS } from "./cli";

/** Register `quest init`. */
export function registerInit(cli: Cli): void {
	const { print, program, root } = cli;
	program
		.command("init")
		.summary("Install skill stubs, a quest root, agent pointers, and the merge driver")
		.description(
			"Install Quest in the repository at --root: a stub per skill under .claude/skills/ and .agents/skills/, " +
				"quest/README.md when missing, a `Quests: ` line in AGENTS.md (or CLAUDE.md when only that exists), a " +
				"merge=quest line in .gitattributes, and the merge.quest driver in the clone's git config. It is safe to " +
				"rerun, as after an upgrade: it refreshes the stubs nobody edited and removes those of retired skills. Your " +
				"agent's own settings are quest setup's.\n\n" +
				"Prints each path it changed, one per line, and nothing when all is current.\n\n" +
				"Exits 0 when done, 2 for invalid arguments, and 1 for other failures, such as a conflicting path, which it " +
				"names before changing anything.\n\n" +
				`${DOCS}/getting-started.md#set-it-up`,
		)
		.action(async () => {
			const { init } = await import("../quest/setup");
			for (const line of init(root())) print(line);
		});
}
