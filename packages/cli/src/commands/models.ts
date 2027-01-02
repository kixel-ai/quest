import type { Size } from "@kixel-ai/quest-core/doc";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import type { Routing } from "@kixel-ai/quest-core/record";
import { ARMS, SIZES } from "@kixel-ai/quest-protocol/constants";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { Argument, Option } from "commander";
import type { Arm } from "../review/models";
import { MODEL_ROLES, type Model, type ModelRole, model } from "../review/roles";
import { entryArgument, passedEntry, type RouteOptions, routeLine } from "../telemetry/route-command";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

interface ModelsOptions {
	role: ModelRole;
	arm?: Arm;
	cohort?: string;
	pr?: string;
	route?: boolean;
	lead?: Model;
	passed?: RouteOptions["passed"];
	json?: boolean;
}

const modelsOutput = s.array(
	s.object({
		...model.shape,
		/** With `--route`, the command that records the entry's routing. */
		routeCommand: s.optional(s.string()),
		/** With `--pr`, the running writer A/B arm and cohort the PR keeps whichever entry runs. */
		arm: s.optional(s.enum(ARMS)),
		cohort: s.optional(s.string()),
	}),
);

/** Register `quest models`. */
export function registerModels(cli: Cli): void {
	const { print, printJson, program, settle, warn } = cli;

	program
		.command("models")
		.summary("Print the harnesses, models, and efforts for a role and size, ranked")
		.description(
			"Print the ranked entries for a role and size, the same for every repository unless its AGENTS.md " +
				"names others: the built-in ladders, less each one this host's models.json replaces " +
				"(~/.config/quest/models.json, or the file QUEST_MODELS_FILE names). A code quest runs on the first code " +
				"entry that can run, unless the host's writerStarts starts it on another, which quest next --json and quest " +
				"unblocked --json show, and an advice quest runs on the first advice entry (built in, Neon then Opus, never " +
				"Codex/Astra). Review entries fill the " +
				"seats of a PR in order; `quest review --help` says how many it has. --arm with --cohort prints a writer A/B arm's entry at the " +
				"size its cohort enrolls, and refuses an ended cohort.\n\n" +
				"--pr prints what an iterate of that PR runs: the size's code entries (or the advice list with --role advice, never armed), " +
				"ending every line in the writer A/B arm and cohort Kixel Quest records for the PR while its cohort runs for attribution. It needs a " +
				"GitHub token for --role code, and warns and leaves the arm out when the PR's record cannot be read.\n\n" +
				"Prints harness, model, and effort per line, tab-separated; `quest schema models` " +
				"prints the fields of --json. --route prints each entry's `quest records route` command instead, for the " +
				"brief of the session that runs it, or adds it to the JSON as routeCommand. Name each entry you skip " +
				"with --passed, which drops it and adds the flag to the commands below it; also pass --lead on a " +
				"start whose size configures writerStarts or an active writer A/B.\n\n" +
				"Exits 0 when done, and 2 for invalid arguments, an ended cohort included.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addArgument(new Argument("<size>", "The work's size, or the review level").choices(SIZES))
		.addOption(
			new Option("--role <role>", "Model list to print: code, review, or advice").choices(MODEL_ROLES).default("code"),
		)
		.addOption(new Option("--arm <arm>", "Print only this writer A/B arm's entry").choices(ARMS))
		.option("--cohort <cohort>", "The writer A/B cohort of --arm")
		.addOption(new Option("--pr <pr>", `Rank for an iterate of this PR: ${PR_ARGUMENT}`).conflicts(["arm", "cohort"]))
		.option("--route", "Print the command that records each entry's routing")
		.option(
			"--lead <harness/model/effort>",
			"With --route, the entry a code start drew from writerStarts or an active writer A/B",
			entryArgument,
		)
		.option(
			"--passed <harness/model/effort=reason>",
			"With --route, an entry skipped as missing, logged-out, or limited (repeatable)",
			passedEntry,
		)
		.addOption(new JsonOption(() => modelsOutput, "Print a JSON array"))
		.action(async (size: Size, options: ModelsOptions) => {
			const { claimDependencies, pulls } = await cli.forge();
			const { writerCohort } = await import("@kixel-ai/quest-core/experiments");
			const { currentRepository } = await import("../pr/claims");
			const { iterateWriters } = await import("../pr/writers");
			const { armEntry, ladders, sameEntry, WRITER_MODELS } = await import("../review/models");
			const { pullStates } = await import("../telemetry/pr-state");

			/** The entries an iterate of `size` on the PR `value` names runs, with its running writer A/B arm for attribution. */
			const iterating = async (value: string, size: Size) => {
				const [pull] = (await pulls([value])) as [PullRequest];
				const { id } = await currentRepository(await claimDependencies().reader(pull), pull);
				const [state] = await pullStates([{ repositoryId: id, number: pull.number }], {
					env: process.env,
					fetch,
					warn,
				});
				return iterateWriters(size, state?.writers ?? null, "code", process.env);
			};
			const { arm, cohort, lead, passed = [] } = options;
			if (passed.length && !options.route) throw new UsageError("--passed needs --route");
			if (lead !== undefined && !options.route) throw new UsageError("--lead needs --route");
			if (passed.length && arm !== undefined)
				throw new UsageError("--arm prints only that entry, so --passed leaves none; drop --arm and --cohort");
			if (lead !== undefined && arm !== undefined) throw new UsageError("--lead does not apply to --arm");
			if ((options.arm === undefined) !== (options.cohort === undefined))
				throw new UsageError("give --arm and --cohort together");
			if (options.arm !== undefined && options.role !== "code")
				throw new UsageError("--arm and --cohort apply only to --role code");
			if (lead !== undefined && options.role !== "code") throw new UsageError("--lead applies only to --role code");
			if (options.pr !== undefined && options.role === "review")
				throw new UsageError("--pr does not apply to --role review");
			if (lead !== undefined && options.pr !== undefined)
				throw new UsageError("--lead applies only to starts, not --pr iterates");
			const format = (entry: Routing["picked"]) => `${entry.harness}/${entry.model}/${entry.effort}`;
			const show = (ranked: readonly Model[], led: { arm: Arm; cohort: string } | null) => {
				const on = (list: readonly Routing["picked"][], entry: Routing["picked"]) =>
					list.some((each) => sameEntry(each, entry));
				const start = options.role === "code" && options.pr === undefined && arm === undefined;
				const split = start ? (starts[size] ?? []) : [];
				const activeCohort = start && draws.writer ? writerCohort(size) : undefined;
				const arms = activeCohort ? Object.values(WRITER_MODELS[activeCohort.id] ?? {}) : [];
				const leads = start ? (split.length > 0 ? split : arms.length > 0 ? arms : ranked.slice(0, 1)) : [];
				if (lead !== undefined && !on(leads, lead))
					throw new UsageError(`${format(lead)} cannot lead a ${options.role} start at ${size}`);
				const effective = lead !== undefined ? [lead, ...ranked.filter((each) => !sameEntry(each, lead))] : ranked;
				if (lead === undefined) {
					for (const entry of passed)
						if (!on([...ranked, ...split, ...arms], entry))
							throw new UsageError(`${format(entry)} is not on the ${options.role} list at ${size}`);
					if (passed.length > 0 && (split.length > 0 || arms.length > 0)) {
						const source = split.length > 0 ? "writerStarts" : "an active writer A/B";
						throw new UsageError(
							`${size} code starts use ${source}; give --lead <harness/model/effort> with --passed so skipped entries stay in rank order`,
						);
					}
				} else {
					for (const entry of passed)
						if (!on(effective, entry))
							throw new UsageError(
								`${format(entry)} is not on the ${options.role} list at ${size} led by ${format(lead)}`,
							);
				}
				const rank = (entry: Routing["picked"]) => effective.findIndex((each) => sameEntry(each, entry));
				const above = (entry: Model) =>
					passed.filter((each) => rank(each) < rank(entry)).sort((a, b) => rank(a) - rank(b));
				const entries = effective
					.filter((entry) => !on(passed, entry))
					.map((entry) => {
						return {
							...entry,
							...(options.route && {
								routeCommand: routeLine(size, entry, {
									...led,
									passed: above(entry),
									...(options.pr !== undefined && { role: "iterating" }),
								}),
							}),
							...(options.pr !== undefined && led),
						};
					});
				if (options.json) return printJson(modelsOutput, entries);
				for (const { harness, model, effort, arm, cohort, routeCommand } of entries as Infer<typeof modelsOutput>)
					print(routeCommand ?? [harness, model, effort, ...(arm && cohort ? [arm, cohort] : [])].join("\t"));
			};
			const { writers, advice, reviews, starts, draws } = ladders(process.env);
			if (options.pr !== undefined) {
				if (options.role === "advice") return show(advice[size], null);
				return settle(iterating(options.pr, size), ({ arm, cohort, models }) =>
					show(models, arm !== null && cohort !== null ? { arm, cohort } : null),
				);
			}
			if (arm === undefined) {
				const lists = { code: writers[size], review: reviews[size].models, advice: advice[size] };
				return show(lists[options.role], null);
			}
			const entry = armEntry(arm, cohort!);
			if (typeof entry === "string") throw new UsageError(entry);
			show([entry], { arm, cohort: cohort! });
		});
}
