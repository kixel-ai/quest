// `quest review`, and the models it and a quest's writers run.

import { readFileSync } from "node:fs";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { ARMS, type Routing } from "@kixel-ai/quest-core/record";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-core/reviews";
import { GitHub } from "@kixel-ai/quest-github/client";
import { readSnapshots } from "@kixel-ai/quest-github/hold";
import { failedSince } from "@kixel-ai/quest-github/review-trust";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { Argument, Option } from "commander";
import { OWN_REVIEW, runsFromCheckout, runsFromHead } from "../ci/own-build";
import { currentRepository } from "../pr/claims";
import { iterateWriters } from "../pr/writers";
import { covered } from "../review/covered";
import { skip } from "../review/errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "../review/harness";
import { readiness, reviewerEntries, reviewersOutput } from "../review/host";
import {
	ARM_NAMES,
	type Arm,
	armEntry,
	MODEL_ROLES,
	type Model,
	type ModelRole,
	model,
	REVIEWS,
	sameEntry,
	WRITER_MODELS,
	WRITERS,
} from "../review/models";
import { queueReview } from "../review/queue";
import {
	pullMerged,
	pullModels,
	pullOn,
	type Recorded,
	recordOutcome,
	recordRounds,
	requirePosting,
	reviewAuthor,
	selectPull,
} from "../review/record";
import { nextStep, roundLines } from "../review/report";
import { review } from "../review/review";
import { flagged, round, type Started, tally, unneeded } from "../review/types";
import { pullStates, reviewedPull } from "../telemetry/pr-state";
import { passedEntry, type RouteOptions, routeLine } from "../telemetry/route-command";
import { queue } from "../telemetry/send";
import type { Fork } from "../telemetry/sessions";
import { effortLevel } from "./arguments";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

interface ModelsOptions {
	role: ModelRole;
	arm?: Arm;
	cohort?: string;
	pr?: string;
	route?: boolean;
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

/** What a run of `quest review --json` prints. */
const runOutput = s.object({
	/** One per reviewer. */
	rounds: s.array(round),
	/** Every reviewer's findings across the branch's rounds. */
	tallies: s.array(tally),
	level: s.enum(SIZES),
	skipped: s.array(skip),
	/** The second reviewer the round skipped. */
	unneeded: s.nullable(unneeded),
	/** The branch's flagged decisions. */
	decisions: s.array(flagged),
	/** The `Ask first` gates the branch trips; null when a reviewer judged none. */
	askFirst: s.nullable(s.array(s.enum(ASK_FIRST_GATES))),
	/** The acceptance reason under `--accept`. */
	accepted: s.nullable(s.string()),
	/** Whether the review stopped converging, so the maintainer picks what comes next. */
	stalled: s.boolean,
	stallReason: s.nullable(s.string()),
	record: s.nullable(recordOutcome),
	next: s.string(),
});

/** What `--if-needed` prints when no round runs: why the head is covered, and the next step. */
const coveredOutput = s.object({ covered: s.string(), next: s.string() });

const reviewOutput = s.union(runOutput, coveredOutput, reviewersOutput);

/** Register `quest models`. */
export function registerModels(cli: Cli): void {
	const { claimDependencies, print, printJson, program, pulls, settle, warn } = cli;
	/** The entries an iterate of `size` on the PR `value` names runs, its running writer A/B arm's first. */
	const iterating = async (value: string, size: Size) => {
		const [pull] = (await pulls([value])) as [PullRequest];
		const { id } = await currentRepository(new GitHub(claimDependencies().github()), pull);
		const [state] = await pullStates([{ repositoryId: id, number: pull.number }], { env: process.env, fetch, warn });
		return iterateWriters(size, state?.writers ?? null);
	};
	program
		.command("models")
		.summary("Print the harnesses, models, and efforts for a role and size, ranked")
		.description(
			"Print the ranked entries for a role and size, the same for every repository unless its AGENTS.md " +
				"names others. A quest runs on the first code entry that can run. Review entries fill the " +
				"seats of a PR in order; `quest review --help` says how many it has. --arm with --cohort prints a writer A/B arm's entry at the " +
				"size its cohort enrolls, and refuses an ended cohort.\n\n" +
				"--pr prints what an iterate of that PR runs: the size's code entries, after the entry of the writer A/B " +
				"arm Kixel Quest records for the PR while its cohort runs. Every line then ends in the arm and cohort, which the PR keeps whichever runs. It needs a " +
				"GitHub token, and warns and leaves the arm out when the PR's record cannot be read.\n\n" +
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
		.addOption(new Option("--arm <arm>", "Print only this writer A/B arm's entry").choices(ARM_NAMES))
		.option("--cohort <cohort>", "The writer A/B cohort of --arm")
		.addOption(new Option("--pr <pr>", `Rank for an iterate of this PR: ${PR_ARGUMENT}`).conflicts(["arm", "cohort"]))
		.option("--route", "Print the command that records each entry's routing")
		.option(
			"--passed <harness/model/effort=reason>",
			"With --route, an entry skipped as missing, logged-out, or limited (repeatable)",
			passedEntry,
		)
		.addOption(new JsonOption(modelsOutput, "Print a JSON array"))
		.action((size: Size, options: ModelsOptions) => {
			const { arm, cohort, passed = [] } = options;
			if (passed.length && !options.route) throw new UsageError("--passed needs --route");
			if (passed.length && arm !== undefined)
				throw new UsageError("--arm prints only that entry, so --passed leaves none; drop --arm and --cohort");
			if ((options.arm === undefined) !== (options.cohort === undefined))
				throw new UsageError("give --arm and --cohort together");
			if (options.arm !== undefined && options.role !== "code")
				throw new UsageError("--arm and --cohort apply only to --role code");
			if (options.pr !== undefined && options.role !== "code") throw new UsageError("--pr applies only to --role code");
			const show = (ranked: readonly Model[], led: { arm: Arm; cohort: string } | null) => {
				const on = (list: readonly Routing["picked"][], entry: Routing["picked"]) =>
					list.some((each) => sameEntry(each, entry));
				const rank = (entry: Routing["picked"]) => ranked.findIndex((each) => sameEntry(each, entry));
				// An arm's entry leads the list of the size its cohort enrolls, whether or not the size ranks it.
				const arms = options.role === "code" ? Object.values(WRITER_MODELS).flatMap((each) => Object.values(each)) : [];
				for (const entry of passed)
					if (!on([...ranked, ...arms], entry))
						throw new UsageError(
							`${entry.harness}/${entry.model}/${entry.effort} is not on the ${options.role} list at ${size}`,
						);
				const above = (entry: Model) =>
					passed.filter((each) => rank(each) < rank(entry)).sort((a, b) => rank(a) - rank(b));
				const entries = ranked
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
			if (options.pr !== undefined)
				return settle(iterating(options.pr, size), ({ arm, cohort, models }) =>
					show(models, arm !== null && cohort !== null ? { arm, cohort } : null),
				);
			if (arm === undefined) return show(options.role === "review" ? REVIEWS[size].models : WRITERS[size], null);
			const entry = armEntry(arm, cohort!);
			if (typeof entry === "string") throw new UsageError(entry);
			show([entry], { arm, cohort: cohort! });
		});
}

/** Register `quest review`. */
export function registerReview(cli: Cli): void {
	const {
		asJson,
		claimDependencies,
		fail,
		flushRecords,
		out,
		postingDeps,
		print,
		printJson,
		program,
		readDeps,
		root,
		settle,
		warn,
	} = cli;
	program
		.command("review")
		.summary("Have the models its size seats review the committed branch, read-only")
		.description(
			"Review the committed, pushed branch, or --pr, against its base, read-only, and set the result as " +
				"the head's quest review commit status. An XS or S PR, one that changes only quests or Markdown but no agent instructions, " +
				"or a drawn quarter of M PRs seats one reviewer. A larger one, a contributor's, " +
				"or one that changes workflows, actions, or CODEOWNERS seats two of different families; " +
				"`quest models <size> --role review` prints them. Run an installed quest: a PR's own build reviews " +
				"but records nothing.\n\n" +
				"Round 1 reads the whole change. A later round takes --responses with your fix or refutation for " +
				"each finding, then checks those and what changed, skipping the second reviewer while the " +
				"diff touches no file it has not read, unless the PR is a contributor's or changes " +
				"workflows, actions, or CODEOWNERS. High and medium findings hold the head; notes do not.\n\n" +
				"--if-needed first asks whether a round is due. None is when a review with nothing open or flagged " +
				"counts on the pushed head, or when a writer's PR that touches no workflow or action has since gained only " +
				"documentation, or comments that leave its compiled code as it was.\n\n" +
				"The last line names your next step:\n" +
				"  next respond   Fix or refute the findings, then run again with --responses\n" +
				"  next escalate  Rounds stopped converging: ask the maintainer before another\n" +
				"  next done      The head passed\n" +
				"  next stop      Nothing counts yet, for the reason given\n\n" +
				"QUEST_USER_ASKED=1 before the command attests the user's pick to --accept the head's findings.\n\n" +
				"A repository whose AGENTS.md names other reviewers passes --harness, --model, and --effort. A " +
				"--harness run alone cannot pass a head that needs two reviewers.\n\n" +
				"Exits 0 once the round finishes, whatever it found, 2 for invalid arguments or a checkout that " +
				"cannot be reviewed, 3 when too few reviewers could run, naming each and why, and 1 for other " +
				"failures, including a refused status.\n\n" +
				`${DOCS}/review.md`,
		)
		.addOption(
			new Option("--pr <number|url>", "Review an open GitHub PR without checking it out here").conflicts(["branch"]),
		)
		.option("--base <remote/branch>", "Base branch to review against (default: PR base or origin's default branch)")
		.addOption(
			new Option(
				"--harness <name>",
				"The only reviewer to run, instead of the level's pick and second reviewer",
			).choices(REVIEW_HARNESSES),
		)
		.option("--model <model>", "Model the pick, or --harness's reviewer, runs instead")
		.option(
			"--effort <level>",
			"Reasoning effort the pick, or --harness's reviewer, runs at instead, never max",
			effortLevel,
		)
		.addOption(
			new Option("--size <size>", "The PR's size, instead of its quest's, its PR record's, or the default").choices(
				SIZES,
			),
		)
		.option("--responses <file>", "The author's responses to the last round's findings; - reads stdin")
		.option("--new", "Start a new review session instead of resuming the branch's")
		.addOption(
			new Option(
				"--if-needed",
				"Run no round when a review counts on the pushed head, or only trivial edits follow one",
			).conflicts(["new", "responses", "accept"]),
		)
		.option(
			"--branch <name>",
			"Branch whose review session to continue, instead of the checked-out one or its upstream",
		)
		.option(
			"--accept <reason>",
			"Accept the head's open findings for the maintainer's reason, running no reviewer; needs QUEST_USER_ASKED=1",
		)
		.option(
			"--reviewers",
			"Print every reviewer a level seats and whether each harness can run here, running no reviewer",
		)
		.addOption(new JsonOption(reviewOutput, "Print one JSON object, whose fields `quest schema review` prints"))
		.action(
			(options: {
				reviewers?: boolean;
				pr?: string;
				base?: string;
				branch?: string;
				harness?: ReviewHarness;
				model?: string;
				effort?: string;
				size?: Size;
				responses?: string;
				new?: boolean;
				ifNeeded?: boolean;
				accept?: string;
				json?: boolean;
			}) => {
				if (options.reviewers) {
					const read = ["reviewers", "json"];
					if (Object.entries(options).some(([name, value]) => value !== undefined && !read.includes(name)))
						throw new UsageError("--reviewers runs no reviewer, so it takes only --json");
					settle(readiness(process.env, out.transport), (harnesses) => {
						const reviewers = reviewerEntries();
						if (options.json) return printJson(reviewersOutput, { reviewers, harnesses });
						for (const e of reviewers) print(`reviewer ${e.harness} ${e.model} ${e.effort}`);
						for (const h of harnesses)
							print(
								`harness ${h.harness} ${h.state}${h.state === "ready" ? "" : ` ${h.error.replace(/\s+/g, " ").trim()}`}`,
							);
					});
					return;
				}
				const accept = options.accept?.replace(/\s+/g, " ").trim();
				if (accept === "") throw new UsageError("--accept needs the maintainer's reason");
				// Accepting judges the rounds already run on the head, so it takes nothing that would run or reset one.
				if (
					accept !== undefined &&
					(options.responses ?? options.harness ?? options.model ?? options.effort ?? options.new) !== undefined
				)
					throw new UsageError(
						"--accept runs no reviewer, so it takes no --responses, --harness, --model, --effort, or --new",
					);
				const responses =
					options.responses === undefined
						? undefined
						: readFileSync(options.responses === "-" ? 0 : options.responses, "utf8");
				// Queued once the round's record names its sessions, so a flush never reads one as ordinary work.
				const started: Started[] = [];
				let queuedReview = false;
				// Each carries the PR the round recorded on, so a flush never credits a stranger fork's PR on the same branch name.
				const queueStarted = (pull: string | null, fork?: Fork): void => {
					let any = queuedReview;
					for (const session of started.splice(0)) {
						// Only the dashboard loses a session that is not queued, so it never fails the round.
						try {
							const queued = queue({ ...session, pull, ...(fork && { base: fork }) }, process.env);
							for (const notice of queued.notices) warn(notice.replace(/^quest: /, ""));
							any ||= queued.queued;
						} catch (error) {
							warn(`cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
					if (any) flushRecords();
				};
				const run = async () => {
					const deps = claimDependencies();
					const selected =
						options.pr === undefined ? undefined : await selectPull(root(), options.pr, options.base, deps);
					const github = { ...deps, selected };
					if (options.ifNeeded) {
						const named = ({ repository, number }: { repository: string; number: number }) => {
							const [owner, repo] = repository.split("/") as [string, string];
							return { owner, repo, number };
						};
						const why = await covered(
							root(),
							options,
							github,
							async (pull) => (await pullRequestStatuses([named(pull)], await readDeps(named(pull))))[0]!,
							async (pull, reviewed) => failedSince(await deps.reader(named(pull)), named(pull), reviewed),
							async (pull) => (await readSnapshots(await deps.reader(named(pull)), [named(pull)]))[0]!.body,
						);
						if (why !== null) return { covered: why };
					}
					// Decided once, before the round: a PR's own build never records its own review, whatever it finds.
					const own =
						runsFromCheckout(root(), out.entry) || (selected !== undefined && runsFromHead(selected.head, out.entry));
					// Check where the review can be recorded before a reviewer spends a round.
					const posting = own
						? undefined
						: (dir: string, base: string, branch: string, baseSha: string) =>
								requirePosting(dir, base, branch, baseSha, github);
					const reviewed = await review(
						{
							...options,
							selected,
							root: root(),
							responses,
							fresh: options.new,
							accept,
							own,
						},
						{
							env: process.env,
							transport: out.transport,
							models: (dir, base, branch) => pullModels(dir, base, branch, github),
							progress: (pull) => reviewedPull(pull, { env: process.env, fetch, warn }),
							posting,
							// Keep checkout-only runs possible without a forge login.
							merged: own ? undefined : (pull) => pullMerged(pull, github),
							// Only --pr requires a forge lookup for a checkout's own build.
							author: own && !selected ? undefined : (dir, base, branch) => reviewAuthor(dir, base, branch, github),
							...(own && {
								identify: (dir: string, base: string, branch: string) =>
									pullOn(dir, base, branch, github).catch(() => null),
							}),
							queue: (session) => started.push(session),
						},
					);
					return { reviewed, own, github };
				};
				settle(
					run().catch((error: unknown) => {
						queueStarted(null);
						throw error;
					}),
					async (ran) => {
						if ("covered" in ran) {
							const next = `next done: no round ran, since ${ran.covered}`;
							if (options.json) printJson(coveredOutput, { covered: ran.covered!, next });
							else print(next);
							return 0;
						}
						const { reviewed, own, github } = ran;
						const { rounds, tallies, skipped } = reviewed;
						// The rounds are saved in their sessions either way, so their report prints before a failed record.
						let record: Recorded | undefined;
						let failure: unknown;
						try {
							record = own
								? { skipped: OWN_REVIEW }
								: await recordRounds(root(), reviewed, {
										...github,
										...postingDeps,
										enqueue: (upload, hold) =>
											queueReview(upload, hold, {
												...postingDeps,
												warn,
												queued: () => {
													queuedReview = true;
												},
											}),
									});
						} catch (error) {
							failure = error;
						}
						queueStarted(
							record !== undefined && "url" in record ? record.url : null,
							record !== undefined && "url" in record ? record.fork : undefined,
						);
						const status = record !== undefined && "url" in record ? record.status : undefined;
						// An acceptance counts only once GitHub attests the status.
						const accepted = reviewed.accepted !== undefined;
						const attested = failure === undefined && record !== undefined && "url" in record && !status;
						const { stallReason } = reviewed;
						const step = nextStep(rounds, {
							decisions: reviewed.decisions?.length,
							contributor: reviewed.body !== undefined,
							stallReason,
						});
						const next = accepted
							? attested
								? "next done: the maintainer accepted the findings left open on this head"
								: failure !== undefined
									? "next stop: the acceptance was not recorded; fix what the error names, then accept again"
									: "next stop: an acceptance counts only once a maintainer's token sets the quest review status on the pushed head"
							: reviewed.partial && step.startsWith("next done")
								? "next stop: run quest review without --harness to complete the level's seats"
								: own && step.startsWith("next done")
									? `next stop: nothing was recorded, so ${OWN_REVIEW}`
									: step;
						if (options.json)
							printJson(runOutput, {
								rounds,
								tallies,
								level: reviewed.level,
								skipped,
								unneeded: reviewed.unneeded ?? null,
								decisions: reviewed.decisions ?? [],
								askFirst: reviewed.askFirst ?? null,
								accepted: reviewed.accepted ?? null,
								stalled: stallReason !== undefined,
								stallReason: stallReason ?? null,
								record: record ?? null,
								next,
							});
						else {
							for (const line of roundLines(reviewed)) print(line);
							if (record !== undefined)
								print(
									"url" in record
										? `record ${record.url}${status === undefined ? "" : "skipped" in status ? `; status skipped: ${status.skipped}` : `; status refused: ${status.refused}`}${record.post === undefined ? "" : `; post skipped: ${record.post.skipped}`}`
										: `record skipped: ${record.skipped}`,
								);
							print(next);
						}
						if (failure !== undefined)
							return fail(
								new Error(
									`the round finished, but recording it failed: ${failure instanceof Error ? failure.message : String(failure)}`,
									{ cause: failure },
								),
								"stdout has the finished round, which is saved but not recorded on the PR",
							);
						const refused = status !== undefined && "refused" in status ? status.refused : undefined;
						if (refused === undefined && (!accepted || attested)) return 0;
						// Plain output's record line already says so.
						if (asJson())
							fail(
								new Error(refused === undefined ? next : `the review status was refused: ${refused}`),
								"stdout has the finished round",
							);
						return 1;
					},
				);
			},
		);
}
