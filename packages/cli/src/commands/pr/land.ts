import { type Command, Option } from "commander";
import { type Cli, OWNERSHIP, PR_ARGUMENT, TOKEN, UsageError } from "../cli";

/** Register `quest pr land`. */
export function registerLand(cli: Cli, pr: Command): void {
	const { out, root, settle } = cli;
	pr.command("land")
		.summary("Land a PR head with review coverage")
		.description(
			"Land a PR head with verified review coverage, unless it is an allowed exemption or an explicitly requested emergency override: enable auto-merge bound to that SHA, enter the base's merge queue, or " +
				"merge at once when nothing is left to wait for. Prints queued, armed, or merged, then the SHA.\n\n" +
				"Refuses while another session holds the PR, once the head has moved, while a check on it failed, while a " +
				"finding, maintainer decision, or AFK (unsure) item is unsettled, while a contributor's head lacks a " +
				"security pass, and when quest check fails on the head. It releases this session's own hold once nothing " +
				"refuses. Pending checks do not block.\n\n" +
				"Without --squash or --rebase it uses the only method the repository allows, else a merge commit; a " +
				"merge queue applies its own. A quest PR into a branch other than the default first opens the PR " +
				"that retires the quest there.\n\n" +
				"Follow the repository's landing instructions, and never retry with --direct unless the user asks. " +
				"GitHub keeps auto-merge across a push, so disable it before pushing. Run an installed quest: a PR's " +
				"own build never lands it.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[sha]", "Land this full 40-character head SHA")
		.option("--land <sha>", "The same SHA, as an option")
		.option("--token <id>", TOKEN)
		.addOption(new Option("--squash", "Squash and merge").conflicts("rebase"))
		.option("--rebase", "Rebase and merge")
		.option(
			"--allow-unreviewed",
			"Emergency maintainer landing without review for unprotected heads only. Requires QUEST_USER_ASKED=1 and cannot be combined with --auto",
		)
		.option(
			"--auto",
			"Record a coordinator auto-merge pick (default: the user's own, which it comments on the PR when only they " +
				"may land it). Refuses a PR labeled quest:awaiting-pick, one that changes agent rules, and one whose " +
				"review tripped an Ask first gate or flagged unsettled decisions, or whose title marks a breaking change",
		)
		.option("--direct", "Merge at once when repository auto-merge is disabled; wait for checks to pass first")
		.action(
			async (
				value: string,
				positional: string | undefined,
				options: {
					land?: string;
					token?: string;
					auto?: boolean;
					squash?: boolean;
					rebase?: boolean;
					direct?: boolean;
					allowUnreviewed?: boolean;
				},
			) => {
				const { located } = await cli.forge();
				const { OWN_MERGE, runsFromCheckout, runsFromHead } = await import("../../ci/own-build");
				const { holdOf, forget, recordPick, treePrefix } = await import("../pr/ownership");

				if (positional !== undefined && options.land !== undefined)
					throw new UsageError("pass the SHA once, as an argument or with --land");
				if (options.allowUnreviewed && options.auto)
					throw new UsageError("--allow-unreviewed cannot be combined with --auto");
				if (options.allowUnreviewed && process.env.QUEST_USER_ASKED !== "1")
					throw new UsageError("--allow-unreviewed requires QUEST_USER_ASKED=1 after the user explicitly asks");
				const sha = positional ?? options.land;
				if (sha === undefined || !/^[\da-f]{40}$/i.test(sha))
					throw new UsageError("pass the full 40-character SHA of the head to land");
				// The URL names the PR whatever --root is, so the head it pins is checked as well.
				if (runsFromCheckout(root(), out.entry) || runsFromHead(sha, out.entry)) throw new UsageError(OWN_MERGE);
				const method = options.squash ? "squash" : options.rebase ? "rebase" : null;
				settle(
					located(value).then(({ pull, writes }) => {
						const { token, record } = holdOf(pull, options.token);
						return writes.pick(
							pull,
							{ head: sha, method, direct: options.direct ?? false },
							{
								picked: recordPick(cli, pull, options.auto ? "auto_merge" : "manual"),
								auto: options.auto,
								allowUnreviewed: options.allowUnreviewed,
								prefix: treePrefix(root()),
								token,
								released: () => forget(cli, record, token!),
							},
						);
					}),
					({ outcome, head }) => out.stdout(`${outcome} ${head}\n`),
				);
			},
		);
}
