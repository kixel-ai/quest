// `quest pr resolve`: resolve review threads.

import type { Command } from "commander";
import { type Cli, PR_ARGUMENT } from "../cli";

/** Register `quest pr resolve` on `parent`. */
export function registerResolveThreads(cli: Cli, parent: Command): void {
	const { forge, settle } = cli;
	parent
		.command("resolve")
		.description("Resolve review threads, each named by its ID as quest status prints it.")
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
