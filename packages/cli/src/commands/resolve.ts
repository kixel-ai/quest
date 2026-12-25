// `quest resolve`: the merge driver for quest files.

import type { ResolveOptions } from "../quest/resolve";
import { positiveInteger } from "./arguments";
import { type Cli, DOCS } from "./cli";

/** Register `quest resolve`. */
export function registerResolve(cli: Cli): void {
	const { outcome, program, warn } = cli;
	program
		.command("resolve")
		.summary("Merge driver: resolve concurrent edits to a quest's link lists and links")
		.description(
			"Merge <theirs> into <ours> from <base> as git merge-file does, resolving conflicts that only edit " +
				"entries of one Required, Related, or Closes list, or different links on one line. Other conflicts " +
				"keep their markers. quest init registers it as the merge.quest driver for quest/**/*.md.\n\n" +
				"Exits 1 when a conflict remains or the file is binary, and 2 on a failure, where the driver falls " +
				"back to git merge-file.\n\n" +
				`${DOCS}/quest-log.md#merge-quest-lists`,
		)
		.argument("<ours>", "Our version, overwritten with the result (git's %A)")
		.argument("<base>", "The common ancestor (git's %O)")
		.argument("<theirs>", "Their version (git's %B)")
		.option("--marker-size <size>", "Conflict marker length (git's %L; default: 7)", positiveInteger("marker-size"))
		.option("--ours-label <label>", "Our conflict label (git's %X; default: ours)")
		.option("--base-label <label>", "Ancestor conflict label (git's %S; default: base)")
		.option("--theirs-label <label>", "Their conflict label (git's %Y; default: theirs)")
		.action(async (ours: string, base: string, theirs: string, options: ResolveOptions) => {
			const { BinaryFile, resolveFile } = await import("../quest/resolve");
			try {
				if (resolveFile(ours, base, theirs, options) > 0) outcome.code = 1;
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
				// Exit 1 means conflicts remain, so git keeps both sides of a binary file; above it sends the
				// driver to git merge-file.
				outcome.code = error instanceof BinaryFile ? 1 : 2;
			}
		});
}
