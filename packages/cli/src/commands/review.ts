// `quest review`, `quest advise`, and the models they and a quest's writers run.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { InputError, type Routing, SIZES, type Size } from "@kixel-ai/quest-core";
import { Argument, Option } from "commander";
import { OWN_REVIEW, runsFromCheckout, runsFromHead } from "../ci/own-build";
import { knownWriters } from "../pr/writers";
import { AdviseBusyError, adviceLines, advise } from "../review/advise";
import {
	ReviewerUnavailableError,
	ReviewInputError,
	ReviewOutageError,
	TiebreakOutageError,
	UnansweredError,
} from "../review/errors";
import { type HarnessName, REVIEW_HARNESSES, type ReviewHarness } from "../review/harness";
import { readiness, reviewerEntries } from "../review/host";
import {
	ADVICE,
	ARM_NAMES,
	type Arm,
	armEntry,
	MODEL_ROLES,
	type Model,
	type ModelRole,
	REVIEWS,
	sameEntry,
	WRITER_MODELS,
	WRITERS,
} from "../review/models";
import { postedProgress } from "../review/progress";
import { queueReview } from "../review/queue";
import {
	pullBody,
	pullMerged,
	pullModels,
	pullOn,
	type Recorded,
	recordRounds,
	requirePosting,
	reviewAuthor,
	selectPull,
} from "../review/record";
import { nextStep, roundLines } from "../review/report";
import { review } from "../review/review";
import type { Started, UnrecoveredDecisionHold } from "../review/types";
import { invokingSession } from "../telemetry/implementer";
import { passedEntry, type RouteOptions, routeLine } from "../telemetry/route-command";
import { queue } from "../telemetry/send";
import type { Fork } from "../telemetry/sessions";
import { effortLevel, nonEmpty } from "./arguments";
import { type Cli, DOCS, UsageError } from "./cli";

/** Format `next stop: decision list incomplete`, naming each unrecovered hold's head, status, and cause. */
function incompleteDecisionsNext(holds: UnrecoveredDecisionHold[]): string {
	const format = (items: UnrecoveredDecisionHold[]) =>
		items.map(({ head, status }) => `${head} (${status})`).join(", ");
	const historical = holds.filter((hold) => hold.cause === "historical");
	const missing = holds.filter((hold) => hold.cause === "missing");
	const unreadable = holds.filter((hold) => hold.cause === "unreadable");
	const parts: string[] = [];
	if (historical.length)
		parts.push(
			`historical pre-upload review(s) without recorded decisions: ${format(historical)} (flushing uploads cannot recover them; settle from the PR review handoff at maintainer pick)`,
		);
	if (missing.length)
		parts.push(
			`missing verified upload(s): ${format(missing)} (flush queued review records or check the review handoff)`,
		);
	if (unreadable.length)
		parts.push(`unreadable verified upload(s): ${format(unreadable)} (check the warning above and verified uploads)`);
	return parts.length
		? `next stop: decision list incomplete; keep the hold — ${parts.join("; ")}`
		: "next stop: decision list incomplete; keep the hold and check the review handoff and verified uploads";
}

/** quest review's exit code for `error`: 2 for a usage error, 3 when no reviewer could run, else 1. */
function reviewFailure({ out, warn }: Cli, error: unknown): number {
	const outage =
		error instanceof ReviewerUnavailableError ||
		error instanceof ReviewOutageError ||
		error instanceof TiebreakOutageError;
	if (error instanceof ReviewInputError || error instanceof InputError || outage) {
		out.stderr(`error: ${error.message}\n`);
		return outage ? 3 : 2;
	}
	warn(error instanceof Error ? error.message : String(error));
	return 1;
}

interface ModelsOptions {
	role: ModelRole;
	arm?: Arm;
	cohort?: string;
	route?: boolean;
	passed?: RouteOptions["passed"];
	json?: boolean;
}

/** Register `quest models`. */
export function registerModels(cli: Cli): void {
	const { print, program } = cli;
	program
		.command("models")
		.summary("Print the harnesses, models, and efforts for a role and size, ranked")
		.description(
			"Print the ranked entries for a role and size, the same for every repository unless its AGENTS.md " +
				"names others. A code or advice quest runs on the first entry that can run; the first two review " +
				"entries that can run review together. --arm with --cohort prints a writer A/B arm's entry at the " +
				"size its cohort enrolls, and refuses an ended cohort.\n\n" +
				"Prints harness, model, and effort per line, tab-separated; --json prints an array of {harness, " +
				"model, effort} objects. --route prints each entry's `quest records route` command instead, for the " +
				"brief of the session that runs it, or adds it to the JSON as routeCommand. Name each entry you skip " +
				"with --passed, which drops it and adds the flag to the commands below it.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addArgument(new Argument("<size>", "The work's size, or the review level").choices(SIZES))
		.addOption(
			new Option("--role <role>", "Model list to print: code, review, or advice").choices(MODEL_ROLES).default("code"),
		)
		.addOption(new Option("--arm <arm>", "Print only this writer A/B arm's entry").choices(ARM_NAMES))
		.option("--cohort <cohort>", "The writer A/B cohort of --arm")
		.option("--route", "Print the command that records each entry's routing")
		.option(
			"--passed <harness/model/effort=reason>",
			"With --route, an entry skipped as missing, logged-out, or limited (repeatable)",
			passedEntry,
		)
		.option("--json", "Print a JSON array")
		.action((size: Size, options: ModelsOptions) => {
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
			} else if (options.role === "advice") {
				entries = ADVICE[size].models;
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
			if (options.json) print(JSON.stringify(entries));
			else
				for (const e of entries as readonly (Model & { routeCommand?: string })[])
					print(e.routeCommand ?? [e.harness, e.model, e.effort].join("\t"));
		});
}

/** Register `quest review`. */
export function registerReview(cli: Cli): void {
	const { claimDependencies, flushRecords, out, outcome, postingDeps, print, program, root, warn } = cli;
	program
		.command("review")
		.summary("Have a model no weaker than the PR's writers review the committed branch, read-only")
		.description(
			"Review the committed, pushed branch, or --pr, against its base, read-only, and set the result as " +
				"the head's quest review commit status. Two reviewers of different families sit at the PR's size; " +
				"`quest models <size> --role review` prints them. Run an installed quest: a PR's own build reviews " +
				"but records nothing.\n\n" +
				"Round 1 reads the whole change. A later round takes --responses with your fix or refutation for " +
				"each finding, then checks those and what changed, and starts Claude only when Codex leaves a finding open. High and medium findings hold the head; notes do " +
				"not. A tiebreaker rules on Codex's findings that Claude refutes, and an advisor weighs in when scores stall or a third run ends with " +
				"open findings.\n\n" +
				"The last line names your next step:\n" +
				"  next respond  Fix or refute the findings, then run again with --responses\n" +
				"  next revise   Apply the advisor's steps, then run again\n" +
				"  next done     The head passed\n" +
				"  next stop     Nothing counts yet, for the reason given\n" +
				"  next decide   The branch is locked until the user picks\n\n" +
				"QUEST_USER_ASKED=1 before the command attests the user's pick, to unlock a locked branch or to " +
				"--accept its findings. An unattended /quest-afk session may unlock once with QUEST_AFK_UNLOCK=1.\n\n" +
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
		.option(
			"--exclude-model <model>",
			"Never pick this model or a weaker one, instead of avoiding models weaker than the PR's writers (repeatable)",
			(value: string, previous: string[] = []) => [...previous, value],
		)
		.addOption(
			new Option("--size <size>", "The PR's size, instead of its quest's, its PR record's, or the default").choices(
				SIZES,
			),
		)
		.option("--responses <file>", "The author's responses to the last round's findings; - reads stdin")
		.option("--new", "Start a new review session instead of resuming the branch's")
		.option(
			"--branch <name>",
			"Branch whose review session to continue, instead of the checked-out one or its upstream",
		)
		.option(
			"--accept <reason>",
			"Accept the head's open findings for the maintainer's reason, running no reviewer; needs QUEST_USER_ASKED=1",
		)
		.option(
			"--release-missing-upload <status>",
			"With --accept, release this status's missing decision upload, posting the reason on the PR (repeatable)",
			(value: string, previous: string[] = []) => [...previous, value],
		)
		.option(
			"--reviewers",
			"Print every reviewer a level seats and whether each harness can run here, running no reviewer",
		)
		.option("--json", "Print one JSON object")
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action(
			(options: {
				reviewers?: boolean;
				pr?: string;
				base?: string;
				branch?: string;
				harness?: ReviewHarness;
				model?: string;
				effort?: string;
				excludeModel?: string[];
				size?: Size;
				responses?: string;
				new?: boolean;
				accept?: string;
				releaseMissingUpload?: string[];
				json?: boolean;
				claudeSession?: string;
			}) => {
				if (options.reviewers) {
					// Quest's own Claude Code hook appends the hidden --claude-session to every call, which this never reads.
					const read = ["reviewers", "json", "claudeSession"];
					if (Object.entries(options).some(([name, value]) => value !== undefined && !read.includes(name)))
						throw new UsageError("--reviewers runs no reviewer, so it takes only --json");
					outcome.pending = readiness(process.env).then(
						(harnesses) => {
							const reviewers = reviewerEntries();
							if (options.json) print(JSON.stringify({ reviewers, harnesses }));
							else {
								for (const e of reviewers) print(`reviewer ${e.harness} ${e.model} ${e.effort}`);
								for (const h of harnesses)
									print(
										`harness ${h.harness} ${h.state}${h.state === "ready" ? "" : ` ${h.error.replace(/\s+/g, " ").trim()}`}`,
									);
							}
							return 0;
						},
						(error) => reviewFailure(cli, error),
					);
					return;
				}
				const accept = options.accept?.replace(/\s+/g, " ").trim();
				if (accept === "") throw new UsageError("--accept needs the maintainer's reason");
				if (options.releaseMissingUpload?.length && accept === undefined)
					throw new UsageError("--release-missing-upload needs --accept <reason>");
				if (
					options.releaseMissingUpload &&
					(options.releaseMissingUpload.some((id) => !id.trim()) ||
						new Set(options.releaseMissingUpload).size !== options.releaseMissingUpload.length)
				)
					throw new UsageError("--release-missing-upload needs distinct nonempty status IDs");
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
							exclude: options.excludeModel,
							responses,
							fresh: options.new,
							accept,
							releaseMissingUpload: options.releaseMissingUpload,
							own,
						},
						{
							env: process.env,
							models: (dir, base, branch) => pullModels(dir, base, branch, github),
							progress: (pull) => postedProgress(pull, { env: process.env, fetch, warn }),
							writers: (pull) =>
								knownWriters(pull, invokingSession(process.env, options.claudeSession), {
									warn,
									env: process.env,
									home: homedir(),
									fetch,
								}),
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
				outcome.pending = run().then(
					async ({ reviewed, own, github }) => {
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
						// Both explicit `--accept` and advisor `accept` count only once GitHub attests the status.
						const explicitAccept = options.accept !== undefined;
						const advisorAccept = reviewed.acceptedBy === "advisor";
						const attested = failure === undefined && record !== undefined && "url" in record && !status;
						const unattestedAdvisor = advisorAccept && !reviewed.partial && !attested && !own;
						const step = nextStep(
							rounds,
							reviewed.checkpoint,
							!own,
							reviewed.tiebreak,
							reviewed.decisions?.length,
							explicitAccept || unattestedAdvisor ? undefined : reviewed.accepted,
						);
						const next =
							reviewed.incompleteDecisions !== undefined && attested
								? incompleteDecisionsNext(reviewed.incompleteDecisions)
								: explicitAccept
									? attested
										? "next done: the maintainer accepted the findings left open on this head"
										: failure !== undefined
											? "next stop: the acceptance was not recorded; fix what the error names, then accept again"
											: "next stop: an acceptance counts only once a maintainer's token sets the quest review status on the pushed head"
									: unattestedAdvisor
										? failure !== undefined
											? "next stop: the acceptance was not recorded; fix what the error names, then run quest review again"
											: "next stop: an advisor acceptance counts only once a maintainer's token sets the quest review status on the pushed head"
										: reviewed.partial && step.startsWith("next done")
											? "next stop: run quest review without --harness to complete the level's seats"
											: own && step.startsWith("next done")
												? `next stop: nothing was recorded, so ${OWN_REVIEW}`
												: step;
						if (options.json)
							print(
								JSON.stringify({
									rounds,
									tallies,
									level: reviewed.level,
									skipped,
									unneeded: reviewed.unneeded ?? null,
									tiebreak: reviewed.tiebreak ?? null,
									decisions: reviewed.decisions ?? [],
									accepted: reviewed.accepted ?? null,
									record: record ?? null,
									next,
								}),
							);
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
						if (failure === undefined)
							return (status !== undefined && "refused" in status) || (explicitAccept && !attested) || unattestedAdvisor
								? 1
								: 0;
						warn(
							`the round finished, but recording it failed: ${failure instanceof Error ? failure.message : String(failure)}`,
						);
						return 1;
					},
					(error) => {
						queueStarted(null);
						return reviewFailure(cli, error);
					},
				);
			},
		);
}

/** Register `quest advise`. */
export function registerAdvise(cli: Cli): void {
	const { claimDependencies, flushRecords, out, outcome, print, program, root, warn } = cli;
	const enqueue = (session: Parameters<typeof queue>[0]) => {
		// Only the dashboard loses a session that is not queued, so it never fails the call.
		try {
			const queued = queue(session, process.env);
			for (const notice of queued.notices) warn(notice.replace(/^quest: /, ""));
			if (queued.queued) flushRecords();
		} catch (error) {
			warn(`cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	program
		.command("advise")
		.summary("Ask a stronger model, read-only, about a PR decision or a stuck branch")
		.description(
			"Ask a stronger model about a PR decision, or for a fresh approach when a branch is stuck. State the " +
				"choices and constraints, or what you tried and where it is stuck. The advisor also reads the " +
				"change, its quest, the PR's body, and the saved review rounds, compares two or three approaches, " +
				"and answers keep, revise, accept, or drop. It may challenge settled decisions. The command edits " +
				"nothing.\n\n" +
				"The first model that can run answers, at the PR's review level; `quest models <size> --role advice` " +
				"prints them. One call runs on a branch at a time.\n\n" +
				"Exits 0 with the advice, 1 when another call is running on the branch or on another failure, 2 on a " +
				"usage error, and 3 when no advisor could run.\n\n" +
				`${DOCS}/review.md#ask-for-advice`,
		)
		.argument("<question...>", "The choices and constraints, or what you tried and where you are stuck. - reads stdin.")
		.option("--base <remote/branch>", "Base branch the change is against (default: origin's default branch)")
		.option(
			"--branch <name>",
			"Branch whose quest, PR, and saved rounds the checkout's HEAD stands for, instead of the checked-out one or its upstream",
		)
		.option("--limit <text>", "An explicit limit the request you work on states, such as fix the packaging only")
		.option("--json", "Print the advice as JSON")
		.addOption(
			new Option("--harness <name>", "The only advisor to ask, at the PR's level").choices([
				...new Set(SIZES.flatMap((level) => ADVICE[level].models.map((e) => e.harness))),
			]),
		)
		.option("--model <model>", "Model --harness's advisor runs instead")
		.option("--effort <level>", "Reasoning effort --harness's advisor runs at instead, never max", effortLevel)
		.action(
			(
				words: string[],
				options: {
					base?: string;
					branch?: string;
					harness?: HarnessName;
					model?: string;
					effort?: string;
					limit?: string;
					json?: boolean;
				},
			) => {
				const question = words.length === 1 && words[0] === "-" ? readFileSync(0, "utf8") : words.join(" ");
				// An interrupt stops the PR lookup and the running advisor, whose CLI it also reaches, and asks no other.
				const interrupted = new AbortController();
				const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
				const stop = () => interrupted.abort(new Error("quest advise was interrupted"));
				for (const name of signals) process.on(name, stop);
				const github = claimDependencies(interrupted.signal);
				const run = advise(
					{ ...options, root: root(), question },
					{
						env: process.env,
						pull: (dir, base, branch) => pullBody(dir, base, branch, github),
						merged: (pull) => pullMerged(pull, github),
						signal: interrupted.signal,
						queue: enqueue,
					},
				).then((advised) => {
					if (options.json) print(JSON.stringify({ ...advised.call, entry: advised.entry }));
					else for (const line of adviceLines(advised)) print(line);
					return 0;
				});
				outcome.pending = run
					.catch((error) => {
						if (error instanceof AdviseBusyError) {
							out.stderr(`error: ${error.message}\n`);
							return 1;
						}
						if (error instanceof ReviewerUnavailableError) {
							out.stderr(`error: ${error.message}\n`);
							return 3;
						}
						// Every advisor ran but none answered usably: a failure, not a usage error.
						if (error instanceof UnansweredError) {
							warn(error.message);
							return 1;
						}
						return reviewFailure(cli, error);
					})
					.finally(() => {
						for (const name of signals) process.off(name, stop);
					});
			},
		);
}
