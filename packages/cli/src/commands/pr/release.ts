import type { Command } from "commander";
import { type Cli, OWNERSHIP, PR_ARGUMENT, TOKEN } from "../cli";

/** Register `quest pr release`. */
export function registerRelease(cli: Cli, pr: Command): void {
	const { print, settle } = cli;
	pr.command("release")
		.summary("Hand back a PR this session holds")
		.description(
			"Hand back a PR by removing the label this session's hold, or the one --token names, added. Refuses when " +
				"another session holds it now. Unlike the other ownership commands, it works on a merged or closed PR.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.action(async (value: string, options: { token?: string }) => {
			const { located } = await cli.forge();
			const { holdOf, required, forget } = await import("../pr/ownership");

			settle(
				located(value).then(async ({ pull, writes }) => {
					const { token, record } = holdOf(pull, options.token);
					const hold = await writes.release(pull, required(token, value));
					forget(cli, record, hold.token);
					return hold;
				}),
				(hold) => print(`released ${hold.label}`),
			);
		});
}
