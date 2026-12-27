import type { Command } from "commander";
import { type Cli, OWNERSHIP, PR_ARGUMENT, TOKEN } from "../cli";

/** Register `quest pr ready`. */
export function registerReady(cli: Cli, pr: Command): void {
	const { print, settle } = cli;
	pr.command("ready")
		.summary("Hand a PR to reviewers, landing it when nobody needs to pick it")
		.description(
			"Mark a draft ready for review, drop the PR body's settled Waiting section, release this session's hold, and " +
				"land the head as quest pr land does when no gate needs a pick. Prints queued, armed, or merged, then the " +
				"SHA, or not landed: and why. Works on a draft its starter never took a hold on, and on a PR already ready.\n\n" +
				"It lands only a clean, reviewed PR of a writer: a quest's own, a settled add-only plan or import, or a " +
				"parked quest, never one the base's [repo] auto_merge = false in quest.toml, its review, or its paths " +
				"leave to a person. --keep-hold instead lands nothing and prints the hold's token.\n\n" +
				"Refuses while a Maintainer: item under ## Waiting is not checked off as - [x], a head whose quest/* " +
				"branch leaves its quest untouched, and an incomplete ## Caused by line. " +
				"Dropping a Waiting section leaves the PR for a pick, which still exits 0, and labels it quest:awaiting-pick: no " +
				"later quest pr ready or quest pr land --auto lands it until a person picks it with quest pr land or removes the " +
				'label (except when the base sets [repo] decisions = "orchestrator" and no dropped wait is a Maintainer (action) or (PC) step).\n\n' +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.option("--keep-hold", "Only mark it ready, keeping the hold")
		.action(async (value: string, options: { token?: string; keepHold?: boolean }) => {
			const { located } = await cli.forge();
			const { holdOf, forget, landUnpicked } = await import("../pr/ownership");

			const work = async (): Promise<string | null> => {
				const { pull, writes } = await located(value);
				const { token, record } = holdOf(pull, options.token);
				const { hold, cleared } = await writes.ready(pull, token);
				if (options.keepHold) return hold?.token ?? null;
				if (hold) {
					await writes.release(pull, hold.token);
					forget(cli, record, hold.token);
				}
				// Only the session says those items are settled, so a person confirms it.
				if (cleared) return "not landed: it had a ## Waiting section, now dropped, so a person picks it";
				const landed = await landUnpicked(cli, pull, writes);
				if ("skipped" in landed) return `not landed: ${landed.skipped.replace(/\s*\n\s*/g, "; ")}`;
				return `${landed.outcome} ${landed.head}`;
			};
			settle(work(), (line) => (line === null ? undefined : print(line)));
		});
}
