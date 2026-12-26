// `quest pr edit`: replace a PR's title or body.

import type { Command } from "commander";
import { type Cli, PR_ARGUMENT, UsageError, WRITE_EXITS } from "../cli";
import { bodyOptions, bodyText } from "./body";

/** Register `quest pr edit` on `parent`. */
export function registerEdit(cli: Cli, parent: Command): void {
	const { forge, settle } = cli;
	bodyOptions(
		parent
			.command("edit")
			.summary("Replace a PR's title, body, or both")
			.description(`Replace a PR's title, body, or both.\n\n${WRITE_EXITS}`)
			.argument("<pr>", PR_ARGUMENT)
			.option("-t, --title <title>", "New title"),
	).action(async (value: string, options: { title?: string; body?: string; bodyFile?: string }) => {
		const change = { title: options.title ?? null, body: bodyText(options) };
		if (change.title === null && change.body === null) throw new UsageError("pass --title, --body, or --body-file");
		const { located } = await forge();
		settle(
			located(value).then(({ pull, writes }) => writes.edit(pull, change)),
			() => undefined,
		);
	});
}
