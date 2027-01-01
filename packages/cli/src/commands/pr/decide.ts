// `quest pr decide`: record a decision in a PR's body.

import type { Settler } from "@kixel-ai/quest-core/pr-body";
import { type Command, Option } from "commander";
import { oneLine, positiveInteger, requireUserAsked } from "../arguments";
import { type Cli, PR_ARGUMENT, UsageError, WRITE_EXITS } from "../cli";

/** Who `quest pr decide` records: everyone with a current workflow, which leaves out the retired advisor. */
const RECORDED = ["maintainer", "orchestrator", "afk", "afk-unsure", "agent", "triage"] as const;

/** Register `quest pr decide` on `parent`. */
export function registerDecide(cli: Cli, parent: Command): void {
	const { forge, print, settle } = cli;
	parent
		.command("decide")
		.summary("Add a decision to a PR body, or settle one")
		.description(
			"Add a decision to a PR body's ## Decisions, or with --settle-afk relabel an AFK (unsure) one as the " +
				"maintainer's, and print the line. It edits the live body and leaves the rest of it alone.\n\n" +
				"--settle <id> instead adds an entry that settles the one it names, keeping both. An orchestrator may settle " +
				'Agent: and AFK: ones where the base sets [repo] decisions = "orchestrator", and the maintainer any. Without ' +
				"an ID it lists the unsettled ones and exits 3.\n\n" +
				"--comment also posts it as a `Maintainer decision:` or `Orchestrator decision:` comment and prints its URL. " +
				"That comment holds the PR from landing until a new head or a reply answers it, so leave it off for a choice " +
				"the head already implements. Only `land <sha>` holds nothing: it is the maintainer's pick of that head.\n\n" +
				WRITE_EXITS,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addOption(
			new Option("--by <who>", "Who decided; maintainer by default with --settle, and always with --settle-afk")
				.choices(RECORDED)
				.makeOptionMandatory(),
		)
		.option(
			"--text <text>",
			"The decision, on one line; with --settle, why; with --settle-afk, what replaces the AFK choice",
			oneLine,
		)
		.addOption(
			new Option("--settle-afk", "Settle the AFK (unsure) decision --index names as the maintainer's").implies({
				by: "maintainer",
			}),
		)
		.addOption(
			new Option("--settle [id]", "Settle the decision with this ID; leave it out to list them").implies({
				by: "maintainer",
			}),
		)
		.option(
			"--index <n>",
			"Its place in ## Decisions, from 1; leave it out to list the unsettled ones",
			positiveInteger("index"),
		)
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
				const { by, text, index } = options;
				const id = typeof options.settle === "string" ? options.settle : null;
				const settling = options.settle !== undefined;
				if (settling && (options.settleAfk || index !== undefined))
					throw new UsageError("--settle takes neither --settle-afk nor --index");
				if (settling && by !== "maintainer" && by !== "orchestrator")
					throw new UsageError("--settle needs --by maintainer or --by orchestrator");
				const lists = settling ? id === null : options.settleAfk && index === undefined;
				if (by === "maintainer" && !lists) requireUserAsked(process.env, "quest pr decide --by maintainer");
				if (options.comment && by !== "maintainer" && by !== "orchestrator")
					throw new UsageError("--comment needs --by maintainer or --by orchestrator");
				if (options.settleAfk && by !== "maintainer") throw new UsageError("--settle-afk needs --by maintainer");
				if (!options.settleAfk && index !== undefined) throw new UsageError("--index needs --settle-afk");
				if (!settling && !options.settleAfk && text === undefined) throw new UsageError("pass --text");
				const { DECIDERS, decisions, isDecisionId } = await import("@kixel-ai/quest-core/pr-body");
				if (id !== null && !isDecisionId(id))
					throw new UsageError(`${JSON.stringify(id)} is no decision ID; run --settle without one to list them`);
				const { located } = await forge();
				settle(
					(async () => {
						const { pull, writes } = await located(value);
						let said: string;
						if (settling) {
							const { entry, added } = await writes.settleDecision(pull, { id, by: by as Settler, text: text ?? null });
							said = entry.text;
							if (!added) {
								// A comment would speak for whoever settled it, whom this command never checked.
								print(`- ${DECIDERS[entry.by!]}: ${said}`);
								return;
							}
						} else {
							const item = `${DECIDERS[by]}: ${text}`;
							const body = await writes.patch(pull, [
								options.settleAfk
									? // No item is numbered 0, so the refusal lists the unsettled ones.
										{ op: "settle", index: index ?? 0, text: text ?? null }
									: { op: "append", section: "Decisions", item },
							]);
							said = text ?? decisions(body)[index! - 1]!.text;
						}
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
