// `quest upgrade`: update a standalone installation.

import { skipRoot } from "./arguments";
import type { Cli } from "./cli";

/** Register `quest upgrade`. */
export function registerUpgrade(cli: Cli): void {
	const { argv, out, print, program, settle } = cli;
	// Let upgrade own --version <tag> without changing global option parsing for other commands.
	if (argv[skipRoot(argv, 0)] === "upgrade") program.enablePositionalOptions();
	program
		.command("upgrade")
		.description("Update a standalone Quest installation from verified GitHub Releases")
		.option("--version <tag>", "Select a release tag (default: latest)")
		.option("--check", "Report the target version and flag downgrades without installing")
		.action(async (options: { version?: string; check?: boolean }) => {
			const { installation, upgrade } = await import("../sys/upgrade");
			settle(upgrade(options, installation(out.entry ?? [process.argv[1], process.execPath])), print);
		});
}
