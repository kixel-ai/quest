import { type Command, Option } from "commander";
import type { LandRequest } from "../../pr/land-flow";
import { requireUserAsked } from "../arguments";
import { type Cli, OWNERSHIP, PR_ARGUMENT, TOKEN, UsageError } from "../cli";

interface LandOptions {
	land?: string;
	token?: string;
	pick?: boolean;
	squash?: boolean;
	rebase?: boolean;
	direct?: boolean;
	allowUnreviewed?: boolean;
}

/** Register `quest pr land`. */
export function registerLand(cli: Cli, pr: Command): void {
	const { out, settle } = cli;
	pr.command("land")
		.summary("Land a PR head with review coverage")
		.description(
			"Land a PR head with verified review coverage, unless it is an allowed exemption or an explicitly requested emergency override: enable auto-merge bound to that SHA, enter the base's merge queue, or " +
				"merge at once when nothing is left to wait for. Prints queued, armed, or merged, then the SHA.\n\n" +
				"Refuses while another session holds the PR, once the head has moved, while a check on it failed, while a " +
				"finding, maintainer decision, or AFK (unsure) item is unsettled, while a contributor's head lacks a " +
				"security pass, and when quest check fails on the head. It releases this session's own hold once nothing " +
				"refuses. Required pending checks do not block; without a queue, automatic landing waits for running " +
				"optional checks and expected PR workflows, and refuses on [repo] auto_merge = false or requested changes " +
				"(pass --pick for a maintainer's pick).\n\n" +
				"Without --squash or --rebase it uses the only method the repository allows, else a merge commit; a " +
				"merge queue applies its own. A quest PR into a branch other than the default first opens the PR " +
				"that retires the quest there.\n\n" +
				"Automatic landing gates apply by default. In an agent session, --pick and --direct require " +
				"QUEST_USER_ASKED=1 after the user explicitly asks. Follow the repository's landing instructions. " +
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
			"Emergency maintainer pick without review for unprotected heads only. Requires QUEST_USER_ASKED=1",
		)
		.option(
			"--pick",
			"Record a maintainer's pick of this head, clearing Ask first, breaking-title, agent-rule, and awaiting-pick gates",
		)
		.option("--direct", "Merge at once when repository auto-merge is disabled; wait for checks to pass first")
		.action(async (value: string, positional: string | undefined, options: LandOptions) => {
			if (positional !== undefined && options.land !== undefined)
				throw new UsageError("pass the SHA once, as an argument or with --land");
			if (options.pick) requireUserAsked(process.env, "quest pr land --pick");
			if (options.direct) requireUserAsked(process.env, "quest pr land --direct");
			if (options.allowUnreviewed && process.env.QUEST_USER_ASKED !== "1")
				throw new UsageError("--allow-unreviewed requires QUEST_USER_ASKED=1 after the user explicitly asks");
			settle(landHead(cli, value, positional ?? options.land, options), ({ outcome, head }) =>
				out.stdout(`${outcome} ${head}\n`),
			);
		});
}

/** The same checks, hold handling and automatic gates for an explicit land and a coordinator round. */
export async function landHead(
	cli: Cli,
	value: string,
	sha: string | undefined,
	options: LandOptions & Pick<LandRequest, "unattended"> = {},
) {
	const auto = !(options.pick || options.allowUnreviewed);

	if (sha === undefined || !/^[\da-f]{40}$/i.test(sha))
		throw new UsageError("pass the full 40-character SHA of the head to land");
	const { located } = await cli.forge();
	const { OWN_MERGE, runsFromCheckout, runsFromHead } = await import("../../ci/own-build");
	const { holdOf, forget, recordPick, treePrefix } = await import("../pr/ownership");

	// The URL names the PR whatever --root is, so the head it pins is checked as well.
	if (runsFromCheckout(cli.root(), cli.out.entry) || runsFromHead(sha, cli.out.entry)) throw new UsageError(OWN_MERGE);
	const method = options.squash ? "squash" : options.rebase ? "rebase" : null;
	const { pull, writes } = await located(value);
	const { token, record } = holdOf(pull, options.token);
	return writes.pick(
		pull,
		{ head: sha, method, direct: options.direct ?? false },
		{
			picked: recordPick(cli, pull, auto ? "auto_merge" : "manual"),
			auto,
			allowUnreviewed: options.allowUnreviewed,
			unattended: options.unattended,
			prefix: treePrefix(cli.root()),
			token,
			released: () => forget(cli, record, token!),
		},
	);
}
