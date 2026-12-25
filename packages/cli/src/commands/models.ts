// `quest models`: the ranked entries for a role and size.

import type { Routing } from "@kixel-ai/quest-core/record";
import { ARMS, type Arm, SIZES, type Size } from "@kixel-ai/quest-protocol/constants";
import { s } from "@kixel-ai/quest-protocol/schema";
import { Argument, Option } from "commander";
import { MODEL_ROLES, type Model, type ModelRole, model } from "../review/roles";
import { passedEntry, type RouteOptions, routeLine } from "../telemetry/route-command";
import { type Cli, DOCS, JsonOption, UsageError } from "./cli";

interface ModelsOptions {
	role: ModelRole;
	arm?: Arm;
	cohort?: string;
	route?: boolean;
	passed?: RouteOptions["passed"];
	json?: boolean;
}

const modelsOutput = s.array(
	s.object({
		...model.shape,
		/** With `--route`, the command that records the entry's routing. */
		routeCommand: s.optional(s.string()),
	}),
);

/** Register `quest models`. */
export function registerModels(cli: Cli): void {
	const { print, printJson, program } = cli;
	program
		.command("models")
		.summary("Print the harnesses, models, and efforts for a role and size, ranked")
		.description(
			"Print the ranked entries for a role and size, the same for every repository unless its AGENTS.md " +
				"names others. A quest runs on the first code entry that can run. The first review entry that " +
				"can run reviews an XS or S PR; the first two review a larger one, a contributor's, or one that changes " +
				"workflows, actions, or CODEOWNERS. --arm with --cohort prints a writer A/B arm's entry at the " +
				"size its cohort enrolls, and refuses an ended cohort.\n\n" +
				"Prints harness, model, and effort per line, tab-separated; `quest schema models` " +
				"prints the fields of --json. --route prints each entry's `quest records route` command instead, for the " +
				"brief of the session that runs it, or adds it to the JSON as routeCommand. Name each entry you skip " +
				"with --passed, which drops it and adds the flag to the commands below it.\n\n" +
				"Exits 0 when done, and 2 for invalid arguments, an ended cohort included.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addArgument(new Argument("<size>", "The work's size, or the review level").choices(SIZES))
		.addOption(
			new Option("--role <role>", "Model list to print: code, which also ranks advice quests, or review")
				.choices(MODEL_ROLES)
				.default("code"),
		)
		.addOption(new Option("--arm <arm>", "Print only this writer A/B arm's entry").choices(ARMS))
		.option("--cohort <cohort>", "The writer A/B cohort of --arm")
		.option("--route", "Print the command that records each entry's routing")
		.option(
			"--passed <harness/model/effort=reason>",
			"With --route, an entry skipped as missing, logged-out, or limited (repeatable)",
			passedEntry,
		)
		.addOption(new JsonOption(() => modelsOutput, "Print a JSON array"))
		.action(async (size: Size, options: ModelsOptions) => {
			const { armEntry, REVIEWS, sameEntry, WRITER_MODELS, WRITERS } = await import("../review/models");
			const { arm, cohort, passed = [] } = options;
			if (passed.length && !options.route) throw new UsageError("--passed needs --route");
			if (passed.length && arm !== undefined)
				throw new UsageError("--arm prints only that entry, so --passed leaves none; drop --arm and --cohort");
			if ((options.arm === undefined) !== (options.cohort === undefined))
				throw new UsageError("give --arm and --cohort together");
			if (options.arm !== undefined && options.role !== "code")
				throw new UsageError("--arm and --cohort apply only to --role code");
			let entries: readonly Model[];
			if (options.role === "review") {
				entries = REVIEWS[size].models;
			} else {
				entries = WRITERS[size];
				if (options.arm !== undefined) {
					const entry = armEntry(options.arm, options.cohort!);
					if (typeof entry === "string") throw new UsageError(entry);
					entries = [entry];
				}
			}
			if (options.route) {
				const all = entries;
				// An arm's entry leads the list of the size its cohort enrolls, whether or not the size ranks it.
				const arms = options.role === "code" ? Object.values(WRITER_MODELS).flatMap((each) => Object.values(each)) : [];
				const rank = (entry: Routing["picked"]) => all.findIndex((each) => sameEntry(each, entry));
				for (const entry of passed)
					if (![...all, ...arms].some((each) => sameEntry(each, entry)))
						throw new UsageError(
							`${entry.harness}/${entry.model}/${entry.effort} is not on the ${options.role} list at ${size}`,
						);
				entries = all.filter((entry) => !passed.some((each) => sameEntry(each, entry)));
				const above = (entry: Model) =>
					passed.filter((each) => rank(each) < rank(entry)).sort((a, b) => rank(a) - rank(b));
				entries = entries.map((entry) => ({
					...entry,
					routeCommand: routeLine(size, entry, { arm, cohort, passed: above(entry) }),
				}));
			}
			if (options.json) printJson(modelsOutput, entries);
			else
				for (const e of entries as readonly (Model & { routeCommand?: string })[])
					print(e.routeCommand ?? [e.harness, e.model, e.effort].join("\t"));
		});
}
