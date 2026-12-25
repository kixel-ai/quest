// `quest pr classify-bot`: whether a bot's PR may request its own landing.

import { appendFileSync } from "node:fs";
import type { Command } from "commander";
import { type Cli, DOCS, PR_ARGUMENT, UsageError } from "../cli";

/** Register `quest pr classify-bot` on `parent`. */
export function registerClassifyBot(cli: Cli, parent: Command): void {
	const { forge, outputs, print, printJson, settle } = cli;
	outputs.set("pr classify-bot", async () => (await import("../../pr/bot")).botAction);
	parent
		.command("classify-bot")
		.summary("Judge whether a bot's PR may request its own landing")
		.description(
			"Judge from GitHub alone whether a Dependabot update may request its own landing, " +
				"and print {action} as JSON: request_landing, or writer_handoff with its reason when a maintainer must " +
				"land it; `quest schema pr classify-bot` prints its fields. It hands off commits Dependabot did not make, protected and denied paths, and a base with " +
				"neither a merge queue nor a required check. \n\n" +
				"Exits 0 for either action, 2 for invalid arguments, and 1 for other failures, such as any other author, a " +
				"fork, a moved head, or an incomplete file list.\n\n" +
				`${DOCS}/pull-requests/bots.md`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.requiredOption("--head <sha>", "Judge this full 40-character lowercase head SHA")
		.option("--deny <pattern...>", "Hand off a PR changing a path matching any of these patterns")
		.option(
			"--github-output",
			"Write request_landing=true or false to $GITHUB_OUTPUT, and print a handoff as a workflow notice",
		)
		.action(async (value: string, options: { head: string; deny?: string[]; githubOutput?: boolean }) => {
			if (!/^[\da-f]{40}$/.test(options.head)) throw new UsageError("--head needs a full 40-character lowercase SHA");
			const { patternError } = await import("@kixel-ai/quest-core/paths");
			const deny = options.deny ?? [];
			for (const pattern of deny) {
				const problem = patternError(pattern);
				if (problem !== null)
					throw new UsageError(`--deny ${JSON.stringify(pattern)} is not a path pattern: ${problem}`);
			}
			const output = process.env.GITHUB_OUTPUT;
			if (options.githubOutput && !output) throw new UsageError("--github-output needs GITHUB_OUTPUT set");
			const { GitHubReader, reading } = await import("@kixel-ai/quest-github/client");
			const { botAction, classifyBot } = await import("../../pr/bot");
			const { github, pulls } = await forge();
			settle(
				// It guards a write, so it reads GitHub itself with the caller's own token.
				(async () => {
					const [pull] = await pulls([value]);
					const reader = new GitHubReader(reading(github()));
					return { pull: pull!, result: await classifyBot(reader, pull!, { head: options.head, deny }) };
				})(),
				({ pull, result }) => {
					if (!options.githubOutput) return printJson(botAction, result);
					appendFileSync(output!, `request_landing=${result.action === "request_landing"}\n`);
					if (result.action === "request_landing") return print("The update can request landing");
					const url = `https://github.com/${pull.owner}/${pull.repo}/pull/${pull.number}`;
					const notice = `${url} needs a maintainer: ${result.reason}. Turn off any auto-merge an earlier head left on. After review, run: quest merge ${url} --land ${options.head}`;
					// A path may hold a line break, which would start another workflow command.
					print(`::notice::${notice.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
				},
			);
		});
}
