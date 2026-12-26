// `quest pr park`: fold a blocked draft back into its quest.

import { setTimeout as sleep } from "node:timers/promises";
import { InputError } from "@kixel-ai/quest-core/errors";
import type { Command } from "commander";
import { type Cli, DOCS, PR_ARGUMENT } from "../cli";

/** Register `quest pr park` on `parent`. */
export function registerPark(cli: Cli, parent: Command): void {
	const { forge, print, root, settle } = cli;
	parent
		.command("park")
		.summary("Fold a blocked draft back into its quest")
		.description(
			"Fold a blocked draft back into its quest. It keeps the draft's commits on parked/<quest>, opens a " +
				"quest-park/* PR adding the draft's ## Waiting and ## Scheduled items to the quest, and lands that as quest pr " +
				"ready does. The draft closes and its quest/* branch goes once it lands, and quest start resumes the work.\n\n" +
				"Prints the kept branch, the PR's URL, and queued, armed, merged, or not landed: and why. Run it again on " +
				"the same draft to finish a run that stopped, or to park a head pushed since.\n\n" +
				"Refuses a PR that is ready, held, from a fork, or into another base, a draft without a ## Waiting " +
				"section, and a base whose auto-merge no quest-land watches.\n\n" +
				"Exits 0 when done, not landed included, 3 when refused, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests/park.md`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--quest <path>", "The quest to park it on, when its branch names none on the default branch")
		.action(async (value: string, options: { quest?: string }) => {
			const { lookup } = await import("@kixel-ai/quest-core/ready");
			const { target } = await import("../../pr/claims");
			const { parkPull } = await import("../../pr/park");
			const { landUnpicked } = await import("./ownership");
			const { claimDependencies, located } = await forge();
			settle(
				(async () => {
					const { pull, writes } = await located(value);
					const deps = claimDependencies();
					const at = await target(root(), "origin", deps);
					const quest = options.quest === undefined ? null : lookup(at.tree.docs, options.quest);
					if (options.quest !== undefined && quest === null)
						throw new InputError(`${options.quest} is not a quest on the default branch`);
					return parkPull(root(), at, pull, quest?.path ?? null, {
						...deps,
						sleep,
						land: async (parking) => {
							await writes.ready(parking, null);
							return landUnpicked(cli, parking, writes);
						},
					});
				})(),
				(lines) => {
					for (const line of lines) print(line);
				},
			);
		});
}
