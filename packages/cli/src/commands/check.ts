// `quest check`: every structural mistake in the tree.

import { resolve } from "node:path";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest check`. */
export function registerCheck(cli: Cli): void {
	const { outcome, print, program, root, warn } = cli;
	program
		.command("check")
		.summary("Report every structural mistake in the tree; exit non-zero if any")
		.description(
			"Report every structural mistake in the tree, the skill stubs, and quest.toml.\n\n" +
				"--base also checks that a PR from a quest's branch deletes or edits that quest and adds none; fetch " +
				"<ref> first, since a stale base misjudges both. --fix first drops links to finished quests, as " +
				"after merging the base, and repairs misleveled section headings, printing M for each document it " +
				"edits and leaving the edits unstaged.\n\n" +
				"Prints the document count when nothing is wrong, else each finding on stderr. Exits 0 when the tree is " +
				"sound, 1 on any finding or other failure, and 2 for invalid arguments.\n\n" +
				`${DOCS}/quest-log.md#check-a-quests-pr`,
		)
		.option(
			"--base <ref>",
			"Also check that the quest branch deletes or edits its quest and adds none, against this ref",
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
			const { check, formatFinding } = await import("@kixel-ai/quest-core/rules");
			const { manifestProblems, workingTree } = await import("../ci/manifest");
			const { checkoutRoot, questRoot } = await import("../quest/rules");
			const { referenceFindings, stubFindings } = await import("../quest/setup");
			const { checkout, collect } = await import("../quest/tree");
			if (options.fix) {
				const { fixQuests } = await import("../quest/move");
				for (const line of fixQuests(root())) print(line);
			}
			const tree = checkout(root(), warn);
			const findings = check(tree.docs, tree.exists);
			if (options.base !== undefined) {
				const { landed } = await import("../pr/landed");
				findings.push(...landed(root(), options.base, { branch: options.branch }));
			}
			// A tree nested in another checkout, such as an example, has no stubs or quest.toml of its own.
			// quest.toml applies at any checkout's root, as quest merge checks it, and outside any checkout, such as a
			// flake's source in the Nix store.
			const own = questRoot(resolve(root())) === resolve(root());
			const manifest = checkoutRoot(resolve(root())) === resolve(root());
			const repository = [
				...(options.stubs && own ? stubFindings(root()) : []),
				...(options.stubs && manifest ? manifestProblems(workingTree(root())) : []),
				...(options.stubs && manifest ? referenceFindings(root()) : []),
			];
			if (findings.length === 0 && repository.length === 0) {
				const count = collect(root()).length;
				print(`quest: ${count} documents ok`);
				return;
			}
			for (const finding of findings) warn(formatFinding(finding));
			for (const problem of repository) warn(problem);
			outcome.code = 1;
		});
}
