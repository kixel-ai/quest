import { type Cli, DOCS, JsonOption, READ_EXITS, UsageError } from "./cli";

/** Register `quest issues`. */
export function registerIssues(cli: Cli): void {
	const { forge, print, printJson, program, root } = cli;
	program
		.command("issues")
		.summary("List issues to triage and issues missing a quest label")
		.description(
			"List open issues without the quest label, separating issues to triage from those already owned by " +
				"a quest on the upstream default branch. Count remaining issues covered by open PRs. " +
				"quest check --issues lists open issues with the quest label that no local quest mentions. " +
				"Neither command changes issues.\n\n" +
				`quest schema issues describes the JSON output.\n\n${READ_EXITS}\n\n${DOCS}/quest-log.md#find-untriaged-issues`,
		)
		.option("--include-covered", "Also list issues covered only by open PRs in text output")
		.option("--remote <name>", "Remote whose upstream holds the issues", "origin")
		.addOption(
			new JsonOption(
				async () => (await import("@kixel-ai/quest-github/issues")).issuesOutput,
				"Print all three groups as JSON",
			),
		)
		.action(async (options: { includeCovered?: boolean; json?: boolean; remote: string }) => {
			const { issuesOutput, listIssues } = await import("@kixel-ai/quest-github/issues");
			const { target } = await import("../pr/claims");
			const deps = (await forge()).claimDependencies();
			const { up, tree } = await target(root(), options.remote, deps);
			if (!up.github) throw new UsageError(`${options.remote} does not name a github.com repository`);
			const { repository, prefix } = up.github;
			const result = await listIssues(await deps.reader(repository), repository, prefix, tree.docs);
			if (options.json) return printJson(issuesOutput, result);
			for (const { url } of result.untriaged) print(`untriaged\t${url}`);
			for (const { url, quest, coveringPrs } of result.ownedInBase)
				print(["ownedInBase", url, quest, ...coveringPrs].join("\t"));
			if (options.includeCovered)
				for (const { url, coveringPrs } of result.coveredByPr) print(["coveredByPr", url, ...coveringPrs].join("\t"));
			print(`coveredByPr\t${result.coveredByPr.length}`);
		});
}
