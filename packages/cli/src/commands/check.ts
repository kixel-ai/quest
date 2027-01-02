// `quest check`: every structural mistake in the tree.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Cli, DOCS, UsageError } from "./cli";

interface CheckOptions {
	base?: string;
	branch?: string;
	fix?: boolean;
	issues?: boolean;
	remote?: string;
	stubs: boolean;
}

/** Register `quest check`. */
export function registerCheck(cli: Cli): void {
	const { forge, outcome, print, program, root, settle, warn } = cli;
	program
		.command("check")
		.summary("Report every structural mistake in the tree; exit non-zero if any")
		.description(
			"Report every structural mistake in the tree, the skill stubs, and quest.toml.\n\n" +
				"--base fails only on findings introduced since HEAD's merge base with <ref>, printing older ones as " +
				"warnings. It checks for new quests on implementation branches and edits or deletions of claimed quests. " +
				"Fetch <ref> first, since a stale base misjudges them all. --fix first drops links to finished quests, as " +
				"after merging the base, and repairs misleveled section headings, printing M for each document it " +
				"edits and leaving the edits unstaged.\n\n" +
				"--issues also reads GitHub for open issues labeled quest that no quest here mentions, and prints each one's " +
				"URL, the PRs it links with their state, and title, tab-separated. It changes nothing, and what it lists fails " +
				"no check. Fast-forward the checkout first.\n\n" +
				"Warnings do not fail the check. They flag tasks that request caching but cannot use it, a " +
				"missing Quest reference in root instructions when a tree or manifest remains without skill stubs, and, " +
				"without --base, a stub missing beside others, as after an upgrade that adds a skill.\n\n" +
				"Prints the document count when nothing fails, and each finding on stderr. Exits 0 when the tree is " +
				"sound or --base finds only older mistakes, 1 on any other finding or failure, and 2 for invalid " +
				"arguments.\n\n" +
				`${DOCS}/quest-log.md#check-a-quests-pr`,
		)
		.option(
			"--base <ref>",
			"Check new findings since this ref, quest additions on implementation branches, and edits to claimed quests",
		)
		.option("--branch <name>", "The PR's head branch, when it differs from the current branch (needs --base)")
		.option("--no-stubs", "Skip checks of skill stubs, the root Quest reference and quest.toml")
		.option(
			"--fix",
			"First drop links to finished quests and repair misleveled section headings, leaving the edits unstaged",
		)
		.option("--issues", "Also list the upstream's open issues labeled quest that no quest mentions")
		.option("--remote <name>", "Remote whose upstream holds the issues (needs --issues)")
		.action(async (options: CheckOptions) => {
			if (options.branch !== undefined && options.base === undefined) {
				throw new UsageError("--branch requires --base");
			}
			if (options.remote !== undefined && !options.issues) throw new UsageError("--remote requires --issues");
			const { manifestProblems, manifestWarnings, workingTree } = await import("../ci/manifest");
			const { checkTree, PREEXISTING } = await import("../pr/landed");
			const { checkoutRoot } = await import("../sys/path");
			const { checkout, referenced, referenceFindings, referenceWarning, stubFindings } = await import(
				"../quest/setup"
			);
			const { collect, under } = await import("../quest/tree");
			if (options.fix) {
				const { fixQuests } = await import("../quest/move");
				for (const line of fixQuests(root())) print(line);
			}
			// A tree nested in another checkout, such as an example, has no stubs or quest.toml of its own.
			// quest.toml applies at any checkout's root, as quest merge checks it, and outside any checkout, such as a
			// flake's source in the Nix store.
			const own = existsSync(join(resolve(root()), ".git"));
			const manifest = checkoutRoot(resolve(root())) === resolve(root());
			// A manifest alone warrants the warning even when scanning the quest tree will fail.
			if (options.stubs && manifest) {
				const warning = referenceWarning(checkout(root()));
				if (warning) warn(warning);
			}
			/** The stubs a bare check cannot tell were deleted rather than added by a newer Quest, so an upgrade fails no tree. */
			const absent: string[] = [];
			const stubs = (repo: ReturnType<typeof checkout>): string[] => {
				const found = stubFindings(repo);
				// The merge base lacks a new skill's stub too, so only a deletion is introduced there.
				if (options.base !== undefined) return [...found.errors, ...found.absent];
				absent.push(...found.absent);
				return found.errors;
			};
			const { introduced, existing } = checkTree(
				root(),
				warn,
				({ checkout, read }) => [
					// Only a tree that uses Quest has stubs, which the merge base may not yet.
					...(options.stubs && own && referenced(checkout) ? stubs(checkout) : []),
					...(options.stubs && manifest ? manifestProblems(read) : []),
					...(options.stubs && manifest ? referenceFindings(checkout) : []),
				],
				options,
			);
			for (const finding of existing) warn(`${PREEXISTING} ${options.base}: ${finding}`);
			for (const finding of absent) warn(`warning: ${finding}`);
			for (const finding of introduced) warn(finding);
			if (options.stubs && manifest) for (const warning of manifestWarnings(workingTree(root()))) warn(warning);
			if (introduced.length > 0) outcome.code = 1;
			else {
				const count = collect(root()).length;
				print(`quest: ${count} documents ${existing.length > 0 ? `add no findings since ${options.base}` : "ok"}`);
			}
			if (!options.issues) return;
			const { orphanIssues } = await import("../pr/liveness");
			const { claimDependencies } = await forge();
			const { code } = outcome;
			const quests = collect(root()).map((path) => readFileSync(under(root(), path), "utf8"));
			settle(orphanIssues(root(), options.remote ?? "origin", quests, claimDependencies()), (orphans) => {
				for (const { url, links, title } of orphans) {
					const shown = links.map(({ kind, detail }) => `${kind} ${detail}`).join(", ");
					print(`${url}\t${shown}\t${title.replace(/\p{Cc}/gu, " ")}`);
				}
				return code;
			});
		});
}
