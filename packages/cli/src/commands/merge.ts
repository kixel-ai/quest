// `quest merge`: land a PR's reviewed head.

import { Option } from "commander";
import { type Cli, OWNERSHIP, PR_ARGUMENT, UsageError } from "./cli";

/** Register `quest merge`. */
export function registerMerge(cli: Cli): void {
	const { forge, out, program, root, settle } = cli;
	program
		.command("merge")
		.summary("Land a PR's reviewed head")
		.description(
			"Land a PR's reviewed head: enable auto-merge bound to that SHA, enter the base's merge queue, or " +
				"merge at once when nothing is left to wait for. Prints queued, armed, or merged, then the SHA.\n\n" +
				"Refuses while a session holds the PR, once the head has moved, while a check on it failed, while a " +
				"finding, maintainer decision, or AFK (unsure) item is unsettled, while a contributor's head lacks a " +
				"security pass, and when quest check fails on the head. Release your own hold first. Pending checks " +
				"do not block.\n\n" +
				"Without --squash or --rebase it uses the only method the repository allows, else a merge commit; a " +
				"merge queue applies its own. A quest PR into a branch other than the default first opens the PR " +
				"that retires the quest there.\n\n" +
				"Follow the repository's landing instructions, and never retry with --direct unless the user asks. " +
				"GitHub keeps auto-merge across a push, so disable it before pushing. Run an installed quest: a PR's " +
				"own build never lands it.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.requiredOption("--land <sha>", "Land this full 40-character head SHA")
		.addOption(new Option("--squash", "Squash and merge").conflicts("rebase"))
		.option("--rebase", "Rebase and merge")
		.option(
			"--auto",
			"Record a coordinator auto-merge pick (default: manual). Refuses a PR labeled quest:awaiting-pick, or whose " +
				"review flagged decisions no Maintainer: entry in ## Decisions settles, unless it only parks a quest",
		)
		.option("--direct", "Merge at once when repository auto-merge is disabled; wait for checks to pass first")
		.action(
			async (
				value: string,

				options: { land: string; auto?: boolean; squash?: boolean; rebase?: boolean; direct?: boolean },
			) => {
				if (!/^[\da-f]{40}$/i.test(options.land)) throw new UsageError("--land needs a full 40-character SHA");
				const { OWN_MERGE, runsFromCheckout, runsFromHead } = await import("../ci/own-build");
				// The URL names the PR whatever --root is, so the head it pins is checked as well.
				if (runsFromCheckout(root(), out.entry) || runsFromHead(options.land, out.entry))
					throw new UsageError(OWN_MERGE);
				const { recordPick, treePrefix } = await import("./landing");
				const { located } = await forge();
				const method = options.squash ? "squash" : options.rebase ? "rebase" : null;
				settle(
					located(value).then(({ pull, writes }) =>
						writes.pick(
							pull,
							{ head: options.land, method, direct: options.direct ?? false },
							{
								picked: recordPick(cli, pull, options.auto ? "auto_merge" : "manual"),
								auto: options.auto,
								prefix: treePrefix(root()),
							},
						),
					),
					({ outcome, head }) => out.stdout(`${outcome} ${head}\n`),
				);
			},
		);
}
