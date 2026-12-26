// `quest pr caused-by`: name the PR whose regression this one fixes.

import { InputError } from "@kixel-ai/quest-core/errors";
import { FINDERS, type Finder, SEVERITIES, type Severity } from "@kixel-ai/quest-protocol/constants";
import { type Command, Option } from "commander";
import { oneLine } from "../arguments";
import { type Cli, PR_ARGUMENT, UsageError, WRITE_EXITS } from "../cli";

/** Register `quest pr caused-by` on `parent`. */
export function registerCausedBy(cli: Cli, parent: Command): void {
	const { forge, print, settle } = cli;
	parent
		.command("caused-by")
		.summary("Name the PR whose regression this one fixes or redoes")
		.description(
			"Add the PR whose regression this one fixes or redoes to its body's ## Caused by, replacing any line that " +
				"names it for the same incident, and print the line. It " +
				`edits the live body and leaves the rest of it alone.\n\n${WRITE_EXITS}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<culprit>", "The PR at fault, as owner/repo#N")
		.addOption(new Option("--found <finder>", "What found it").choices(FINDERS).makeOptionMandatory())
		.option("--reviewer <name>", "The reviewer that found it, with --found reviewer")
		.addOption(new Option("--severity <level>", "Who it reached").choices(SEVERITIES).makeOptionMandatory())
		.requiredOption("--why <text>", "What it got wrong, on one line", oneLine)
		.option("--replaces <url>", "The closed, unmerged fix this one redoes, as its PR URL")
		.option("--incident <id>", "The incident it closes, as quest records incident named it")
		.action(
			async (
				value: string,

				culprit: string,
				options: {
					found: Finder;
					reviewer?: string;
					severity: Severity;
					why: string;
					replaces?: string;
					incident?: string;
				},
			) => {
				const { found, reviewer, severity, why, incident } = options;
				const named = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(culprit);
				if (named === null) throw new UsageError("name the culprit as owner/repo#N");
				const { causedByItem } = await import("@kixel-ai/quest-core/pr-body");
				const { parsePull } = await import("../../pr/github");
				const replaces = options.replaces === undefined ? null : parsePull(options.replaces);
				if (options.replaces !== undefined && replaces === null)
					throw new UsageError("--replaces needs a GitHub pull request URL");
				const caused = {
					repository: named[1]!.toLowerCase(),
					culprit: Number(named[2]),
					found,
					reviewer: reviewer ?? null,
					severity,
					why,
					replaces: replaces && {
						repository: `${replaces.owner}/${replaces.repo}`.toLowerCase(),
						number: replaces.number,
					},
					incident: incident ?? null,
				};
				const item = causedByItem(caused);
				const { located } = await forge();
				settle(
					(async () => {
						const { pull, writes } = await located(value);
						if (`${pull.owner}/${pull.repo}#${pull.number}`.toLowerCase() === `${caused.repository}#${caused.culprit}`)
							throw new InputError("a PR cannot be its own culprit");
						await writes.patch(pull, [{ op: "cause", caused }]);
					})(),
					() => print(`- ${item}`),
				);
			},
		);
}
