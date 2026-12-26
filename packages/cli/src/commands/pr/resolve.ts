// `quest pr resolve`: resolve review threads.

import type { Command } from "commander";
import { type Cli, PR_ARGUMENT, WRITE_EXITS } from "../cli";

/** Register `quest pr resolve` on `parent`. */
export function registerResolveThreads(cli: Cli, parent: Command): void {
	const { forge, settle } = cli;
	parent
		.command("resolve")
		.summary("Resolve review threads")
		.description(`Resolve review threads, each named by its ID as quest pr status prints it.\n\n${WRITE_EXITS}`)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<threads...>", "Review thread IDs")
		.action(async (value: string, threads: string[]) => {
			const { located } = await forge();
			settle(
				(async () => {
					const { pull, writes } = await located(value);
					for (const thread of threads) await writes.resolve(pull, thread);
				})(),
				() => undefined,
			);
		});
}
