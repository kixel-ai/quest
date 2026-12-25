// `quest check`: every structural mistake in the tree.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest check`. */
export function registerCheck(cli: Cli): void {
	const { outcome, print, program, root, warn } = cli;
	program
		.command("check")
		.summary("Report every structural mistake in the tree; exit non-zero if any")
		.description(
			"Report every structural mistake in the tree, the skill stubs, and quest.toml.\n\n" +
				"--base fails only on findings introduced since HEAD's merge base with <ref>, printing older ones as " +
				"warnings, and also checks that a PR from a quest's branch deletes or edits that quest and adds none; " +
				"fetch <ref> first, since a stale base misjudges them all. --fix first drops links to finished quests, as " +
				"after merging the base, and repairs misleveled section headings, printing M for each document it " +
				"edits and leaving the edits unstaged.\n\n" +
				"Prints the document count when nothing fails, and each finding on stderr. Exits 0 when the tree is " +
				"sound or --base finds only older mistakes, 1 on any other finding or failure, and 2 for invalid " +
				"arguments.\n\n" +
				`${DOCS}/quest-log.md#check-a-quests-pr`,
		)
		.option(
			"--base <ref>",
			"Fail only on findings introduced since this ref, and check that a quest branch deletes or edits its quest and adds none",
		)
		.option("--branch <name>", "The PR's head branch, when it differs from the current branch (needs --base)")
		.option("--no-stubs", "Skip skill stub validation, and skip the quest.toml check")
		.option(
			"--fix",
			"First drop links to finished quests and repair misleveled section headings, leaving the edits unstaged",
		)
		.action(async (options: { base?: string; branch?: string; fix?: boolean; stubs: boolean }) => {
			if (options.branch !== undefined && options.base === undefined) {
				throw new UsageError("--branch requires --base");
			}
			const { manifestProblems } = await import("../ci/manifest");
			const { checkTree, PREEXISTING } = await import("../pr/landed");
			const { checkoutRoot } = await import("../quest/rules");
			const { referenced, referenceFindings, stubFindings } = await import("../quest/setup");
			const { collect } = await import("../quest/tree");
			if (options.fix) {
				const { fixQuests } = await import("../quest/move");
				for (const line of fixQuests(root())) print(line);
			}
			// A tree nested in another checkout, such as an example, has no stubs or quest.toml of its own.
			// quest.toml applies at any checkout's root, as quest merge checks it, and outside any checkout, such as a
			// flake's source in the Nix store.
			const own = existsSync(join(resolve(root()), ".git"));
			const manifest = checkoutRoot(resolve(root())) === resolve(root());
			const { introduced, existing } = checkTree(
				root(),
				warn,
				({ checkout, read }) => [
					// Only a tree that uses Quest has stubs, which the merge base may not yet.
					...(options.stubs && own && referenced(checkout) ? stubFindings(checkout) : []),
					...(options.stubs && manifest ? manifestProblems(read) : []),
					...(options.stubs && manifest ? referenceFindings(checkout) : []),
				],
				options,
			);
			for (const finding of existing) warn(`${PREEXISTING} ${options.base}: ${finding}`);
			for (const finding of introduced) warn(finding);
			if (introduced.length > 0) outcome.code = 1;
			else {
				const count = collect(root()).length;
				print(`quest: ${count} documents ${existing.length > 0 ? `add no findings since ${options.base}` : "ok"}`);
			}
		});
}
