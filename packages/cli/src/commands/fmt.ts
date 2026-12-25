// `quest fmt`: format the repository in its dev shell.

import { type Cli, DOCS } from "./cli";

/** Register `quest fmt`. */
export function registerFmt(cli: Cli): void {
	const { outcome, program, root, warn } = cli;
	program
		.command("fmt")
		.summary("Format the repository in its dev shell (its help: quest help fmt)")
		.description(
			"Format the repository with its dev shell's treefmt, or the run script of quest.toml's [fmt] table. " +
				"Every argument after fmt goes to the formatter, --help and --root included, so Quest's own --root " +
				"goes before fmt. Exits with the formatter's status.\n\n" +
				`${DOCS}/nix.md`,
		)
		.argument("[args...]", "Arguments for treefmt, or the [fmt] script")
		.action(async (args: string[]) => {
			const { fmt } = await import("../ci/fmt");
			try {
				outcome.code = fmt(root(), args, process.env);
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
				outcome.code = 1;
			}
		});
}
