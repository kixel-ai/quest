// `quest changed`: the paths a change touches.

import { Option } from "commander";
import { type Cli, DOCS } from "./cli";

/** Register `quest changed`. */
export function registerChanged(cli: Cli): void {
	const { out, print, program, root, warn } = cli;
	program
		.command("changed")
		.summary("Print the paths a change touches, or its base")
		.description(
			"Print each path changed since the merge base of HEAD and a base ref, sorted, one per line from the " +
				"repository's root: the working tree's diff, both sides of a rename, and untracked files Git does " +
				"not ignore. The base and count go to stderr.\n\n" +
				"The base is the first of: [base]; $QUEST_LAND_BASE; origin/$GITHUB_BASE_REF; the base of the open " +
				"PR gh finds for this branch, or for the one it tracks; the upstream, when it is a main, stable, or " +
				"release branch; origin's [repo] merge branch in quest.toml, else origin/main. An empty value counts " +
				"as none. quest test uses the same order without the PR.\n\n" +
				"Exits 1 when HEAD and the base share no merge base.\n\n" +
				`${DOCS}/ci.md#changed-paths`,
		)
		.argument("[base]", "The ref to diff against")
		.addOption(new Option("--base", "Print only the base ref, resolved or not").conflicts(["mergeBase", "null"]))
		.addOption(new Option("--merge-base", "Print only the merge base's commit SHA").conflicts(["base", "null"]))
		.option("-z, --null", "End each path with NUL instead of a newline, for paths that hold one")
		.option("--offline", "Skip the open PR lookup")
		.action(
			async (
				explicit: string | undefined,

				options: { base?: boolean; mergeBase?: boolean; null?: boolean; offline?: boolean },
			) => {
				const { changes, mergeBase, resolveBase } = await import("../ci/changed");
				const { rootManifest } = await import("../ci/manifest");
				const { git } = await import("../sys/git");
				const top = git(root(), ["rev-parse", "--show-toplevel"]);
				const ref = resolveBase(top, explicit, process.env, {
					merge: () => rootManifest(top)?.repo.merge ?? "main",
					lookupPr: !options.offline,
					warn,
				});
				if (options.base) return print(ref);
				if (options.mergeBase) return print(mergeBase(top, ref));
				const { base, changed } = changes(top, ref);
				warn(`base ${ref} (${base.slice(0, 12)}), ${changed.length} changed paths`);
				const end = options.null ? "\0" : "\n";
				out.stdout(changed.map((path) => `${path}${end}`).join(""));
			},
		);
}
