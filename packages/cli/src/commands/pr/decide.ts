// `quest pr decide`: record a decision in a PR's body.

import type { Settler } from "@kixel-ai/quest-core/pr-body-policy";
import { type Command, Option } from "commander";
import { oneLine, positiveInteger, requireUserAsked } from "../arguments";
import { type Cli, PR_ARGUMENT, UsageError, WRITE_EXITS } from "../cli";

/** Who `quest pr decide` records: everyone with a current workflow, which leaves out the retired advisor. */
const RECORDED = ["maintainer", "orchestrator", "afk", "afk-unsure", "agent", "triage"] as const;
/** What `--settle` lists a decision by: its index, then a hash of what it says. */
const TOKEN = /^([1-9]\d*):[0-9a-f]{8}$/;

/** Register `quest pr decide` on `parent`. */
export function registerDecide(cli: Cli, parent: Command): void {
	const { forge, print, settle } = cli;
	parent
		.command("decide")
		.summary("Add a decision to a PR body, or settle one")
		.description(
			"Add a decision to a PR body's ## Decisions, or with --settle relabel an unsettled one as --by's, and print " +
				"the line. It edits the live body and leaves the rest of it alone.\n\n" +
				"--settle without a value lists the unsettled ones, each after its <index>:<hash>, and exits 3. Pass that " +
				"back to settle one, which refuses if it changed or moved since. It keeps the words unless --text replaces " +
				"them, which one naming a location ## Review flags requires. An orchestrator may settle Agent: and AFK: ones " +
				'where the base sets [repo] decisions = "orchestrator", and the maintainer any.\n\n' +
				"--comment also posts it as a `Maintainer decision:` or `Orchestrator decision:` comment and prints its URL. " +
				"That comment holds the PR from landing until a new head or a reply answers it, so leave it off for a choice " +
				"the head already implements. Only `land <sha>` holds nothing: it is the maintainer's pick of that head.\n\n" +
				WRITE_EXITS,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addOption(
			new Option("--by <who>", "Who decided; maintainer by default with --settle")
				.choices(RECORDED)
				.makeOptionMandatory(),
		)
		.option("--text <text>", "The decision, on one line; with --settle, what the settled one says instead", oneLine)
		.addOption(
			new Option("--settle [index:hash]", "Settle the decision listed as this; leave it out to list them").implies({
				by: "maintainer",
			}),
		)
		.addOption(
			new Option("--settle-afk", "Deprecated: --settle for AFK (unsure) decisions alone, by --index").implies({
				by: "maintainer",
			}),
		)
		.option("--index <n>", "Deprecated: the decision --settle-afk settles, from 1", positiveInteger("index"))
		.option("--comment", "Also post a maintainer or orchestrator decision as a comment")
		.action(
			async (
				value: string,
				options: {
					by: (typeof RECORDED)[number];
					text?: string;
					settleAfk?: boolean;
					settle?: string | true;
					index?: number;
					comment?: boolean;
				},
			) => {
				const { by, text } = options;
				const token = typeof options.settle === "string" ? options.settle.toLowerCase() : null;
				if (options.settle !== undefined && (options.settleAfk || options.index !== undefined))
					throw new UsageError("--settle takes neither --settle-afk nor --index");
				if (!options.settleAfk && options.index !== undefined) throw new UsageError("--index needs --settle-afk");
				if (options.settleAfk && by !== "maintainer") throw new UsageError("--settle-afk needs --by maintainer");
				const settling = options.settle !== undefined || options.settleAfk === true;
				if (settling && by !== "maintainer" && by !== "orchestrator")
					throw new UsageError("--settle needs --by maintainer or --by orchestrator");
				const named = token === null ? null : TOKEN.exec(token);
				if (token !== null && named === null)
					throw new UsageError(
						`${JSON.stringify(token)} is no <index>:<hash> of a decision; run --settle without one to list them`,
					);
				const index = named ? Number(named[1]) : (options.index ?? null);
				if (by === "maintainer" && !(settling && index === null))
					requireUserAsked(process.env, "quest pr decide --by maintainer");
				if (options.comment && by !== "maintainer" && by !== "orchestrator")
					throw new UsageError("--comment needs --by maintainer or --by orchestrator");
				if (!settling && text === undefined) throw new UsageError("pass --text");
				const { DECIDERS } = await import("@kixel-ai/quest-core/pr-body");
				const { located } = await forge();
				settle(
					(async () => {
						const { pull, writes } = await located(value);
						let said = text;
						if (settling)
							({ text: said } = await writes.settle(pull, {
								index,
								expect: token,
								by: by as Settler,
								text: text ?? null,
								unsure: options.settleAfk === true,
							}));
						else await writes.patch(pull, [{ op: "append", section: "Decisions", item: `${DECIDERS[by]}: ${text}` }]);
						print(`- ${DECIDERS[by]}: ${said}`);
						if (!options.comment) return;
						const comment = { body: `${DECIDERS[by]} decision: ${said}`, thread: null };
						print(
							await writes.comment(pull, comment).catch((error: unknown) => {
								throw new Error(
									`the PR body has the decision, but its comment failed, so post only that with quest pr comment: ${error instanceof Error ? error.message : String(error)}`,
								);
							}),
						);
					})(),
					() => undefined,
				);
			},
		);
}
