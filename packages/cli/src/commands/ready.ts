// `quest ready`: hand a PR to reviewers, landing it when nobody needs to pick it.

import { type Cli, OWNERSHIP, PR_ARGUMENT } from "./cli";

/** Register `quest ready`. */
export function registerReady(cli: Cli): void {
	const { forge, print, program, settle } = cli;
	program
		.command("ready")
		.summary("Hand a PR this session holds to reviewers, landing it when nobody needs to pick it")
		.description(
			"Remove the PR body's Waiting section, mark a draft ready for review, release the hold, and land the head " +
				"as quest merge does when no gate needs a pick. Prints queued, armed, or merged, then the SHA, or " +
				"not landed: and why. Without a token, only mark a draft ready that no session holds, then land it the " +
				"same way. Works on a PR already ready.\n\n" +
				"It lands only a clean, reviewed PR of a writer: a quest's own, a settled add-only plan or import, or a " +
				"parked quest, never one the base's [repo] auto_merge = false in quest.toml, its review, or its paths " +
				"leave to a person. --no-land instead keeps the hold and prints its token.\n\n" +
				"Refuses a head whose quest/* branch leaves its quest untouched, and an incomplete ## Caused by line. " +
				"Dropping a Waiting section leaves the PR for a pick, which still exits 0, and labels it quest:awaiting-pick: no " +
				"later quest ready or quest merge --auto lands it until a person picks it with quest merge or removes the label.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token printed by iterate")
		.option("--no-land", "Only mark it ready, keeping the hold")
		.action(async (value: string, token: string | undefined, options: { land: boolean }) => {
			const { forget, landUnpicked } = await import("./landing");
			const { located } = await forge();
			const work = async (): Promise<string | null> => {
				const { pull, writes } = await located(value);
				const { hold, cleared } = await writes.ready(pull, token ?? null);
				if (!options.land) return hold?.token ?? null;
				if (hold) {
					await writes.release(pull, hold.token);
					forget(cli, hold.token);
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
