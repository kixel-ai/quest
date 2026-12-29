// `quest pr edit`: replace a PR's title, body, or one section.

import type { EditableSection } from "@kixel-ai/quest-core/pr-body";
import { type Command, InvalidArgumentError } from "commander";
import { envSessions } from "../../sys/session";
import { type Cli, PR_ARGUMENT, UsageError, WRITE_EXITS } from "../cli";
import { bodyOptions, bodyText } from "./body";

function editableSection(name: string): EditableSection {
	switch (name) {
		case "Summary":
		case "Validation":
		case "Review":
		case "Models":
			return name;
		case "Decisions":
			throw new InvalidArgumentError("edit ## Decisions with quest pr decide");
		case "Waiting":
			throw new InvalidArgumentError("use quest pr hold --checkpoint or quest pr ready for ## Waiting");
		case "Caused by":
			throw new InvalidArgumentError("edit ## Caused by with quest pr caused-by");
		default:
			throw new InvalidArgumentError("expected Summary, Validation, Review, or Models");
	}
}

/** Register `quest pr edit` on `parent`. */
export function registerEdit(cli: Cli, parent: Command): void {
	const { forge, settle } = cli;
	bodyOptions(
		parent
			.command("edit")
			.summary("Replace a PR's title, body, or one section")
			.description(
				`Replace a PR's title, body, or one section. Omit the section heading from its text.\n\n${WRITE_EXITS}`,
			)
			.argument("<pr>", PR_ARGUMENT)
			.option("-t, --title <title>", "New title")
			.option("--section <name>", "Replace only Summary, Validation, Review, or Models", editableSection),
	).action(
		async (value: string, options: { title?: string; body?: string; bodyFile?: string; section?: EditableSection }) => {
			const change = { title: options.title ?? null, body: bodyText(options), section: options.section };
			if (change.section !== undefined && change.body === null)
				throw new UsageError("--section needs --body or --body-file");
			if (change.title === null && change.body === null) throw new UsageError("pass --title, --body, or --body-file");
			const { located } = await forge();
			const allowGovernanceBypass = envSessions(process.env).length === 0 || process.env.QUEST_USER_ASKED === "1";
			settle(
				located(value).then(({ pull, writes }) => writes.edit(pull, change, { allowGovernanceBypass })),
				() => undefined,
			);
		},
	);
}
