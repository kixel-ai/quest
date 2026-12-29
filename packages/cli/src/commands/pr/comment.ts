// `quest pr comment`: comment on a PR, or reply in a thread.

import { maintainerDecision } from "@kixel-ai/quest-core/land-pick";
import type { Command } from "commander";
import { requireUserAsked } from "../arguments";
import { type Cli, PR_ARGUMENT, UsageError, WRITE_EXITS } from "../cli";
import { bodyOptions, bodyText } from "./body";

/** Register `quest pr comment` on `parent`. */
export function registerComment(cli: Cli, parent: Command): void {
	const { forge, print, settle } = cli;
	bodyOptions(
		parent
			.command("comment")
			.summary("Comment on a PR, or reply in a review thread")
			.description(`Comment on a PR, or reply in a review thread, and print the comment's URL.\n\n${WRITE_EXITS}`)
			.argument("<pr>", PR_ARGUMENT)
			.option("--thread <id>", "Reply in this review thread"),
	).action(async (value: string, options: { thread?: string; body?: string; bodyFile?: string }) => {
		const text = bodyText(options);
		if (text === null) throw new UsageError("pass --body or --body-file");
		if (maintainerDecision(text)) requireUserAsked(process.env, "quest pr comment (Maintainer decision)");
		const { located } = await forge();
		settle(
			located(value).then(({ pull, writes }) => writes.comment(pull, { body: text, thread: options.thread ?? null })),
			(url) => print(url),
		);
	});
}
