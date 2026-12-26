// `quest review`, and the models it and a quest's writers run.

import { readFileSync } from "node:fs";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import type { Routing } from "@kixel-ai/quest-core/record";
import { ARMS } from "@kixel-ai/quest-core/record";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-core/reviews";
import { GitHub } from "@kixel-ai/quest-github/client";
import { readSnapshots } from "@kixel-ai/quest-github/hold";
import { failedSince } from "@kixel-ai/quest-github/review-trust";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { Argument, InvalidArgumentError, Option } from "commander";
import { OWN_REVIEW, runsFromCheckout, runsFromHead } from "../ci/own-build";
import { currentRepository } from "../pr/claims";
import { iterateWriters } from "../pr/writers";
import { audit, auditRange } from "../review/audit";
import { covered } from "../review/covered";
import { skip } from "../review/errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "../review/harness";
import {
	ADVICE,
	ARM_NAMES,
	type Arm,
	armEntry,
	MODEL_ROLES,
	type Model,
	type ModelRole,
	model,
	REVIEWS,
	type ReviewModel,
	sameEntry,
	WRITER_MODELS,
	WRITERS,
} from "../review/models";
import { queueReview } from "../review/queue";
import {
	commitReview,
	pullMerged,
	pullModels,
	pullOn,
	type Recorded,
	recordOutcome,
	requirePosting,
	reviewAuthor,
	selectPull,
} from "../review/record";
import { auditLines, conclusion, disposition, roundLines } from "../review/report";
import { review } from "../review/review";
import { flagged, round, type Started, tally, unneeded } from "../review/types";
import { cancelled, interrupts, requested } from "../sys/interrupt";
import { pullStates, reviewedPull } from "../telemetry/pr-state";
import { entryArgument, passedEntry, type RouteOptions, routeLine } from "../telemetry/route-command";
import { queue } from "../telemetry/send";
import { effortLevel, nonEmpty, reviews } from "./arguments";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

/** What `--if-needed` prints when no round runs. */
const coveredOutput = s.object({
	covered: s.string(),
	disposition: s.literal("done"),
	recordError: s.literal(null),
	next: s.string(),
});

const reviewOutput = s.union(
	s.object({
		/** `done` or `respond` once GitHub attests the round, else `unrecorded`. */
		disposition,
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
		/** The acceptance reason under `quest review accept`. */
		accepted: s.nullable(s.string()),
		/** Whether the review stopped converging, so the maintainer picks what comes next. */
		stalled: s.boolean,
		stallReason: s.nullable(s.string()),
		/** Where the round was recorded, and any status GitHub lacks; null when `recordError` stopped it. */
		record: s.nullable(recordOutcome),
		/** Why recording failed, or null. */
		recordError: s.nullable(s.string()),
		next: s.string(),
	}),
	coveredOutput,
);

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
				"names others. A code quest runs on the first code entry that can run, and an advice quest runs on the " +
				"first advice entry (Neon then Opus, never Codex/Astra). Review entries fill the " +
				"seats of a PR in order; `quest review --help` says how many it has. --arm with --cohort prints a writer A/B arm's entry at the " +
				"size its cohort enrolls, and refuses an ended cohort.\n\n" +
				"--pr prints what an iterate of that PR runs: the size's code entries, after the entry of the writer A/B " +
				"arm Kixel Quest records for the PR while its cohort runs (or the advice list with --role advice, never armed). Every line then ends in the arm and cohort, which the PR keeps whichever runs. It needs a " +
				"GitHub token for --role code, and warns and leaves the arm out when the PR's record cannot be read.\n\n" +
				"Prints harness, model, and effort per line, tab-separated; `quest schema models` " +
				"prints the fields of --json. --route prints each entry's `quest records route` command instead, for the " +
				"brief of the session that runs it, or adds it to the JSON as routeCommand. Name each entry you skip " +
				"with --passed, which drops it and adds the flag to the commands below it.\n\n" +
				"Exits 0 when done, and 2 for invalid arguments, an ended cohort included.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addArgument(new Argument("<size>", "The work's size, or the review level").choices(SIZES))
		.addOption(
			new Option("--role <role>", "Model list to print: code, review, or advice").choices(MODEL_ROLES).default("code"),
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
			if (options.pr !== undefined && options.role === "review")
				throw new UsageError("--pr does not apply to --role review");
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
			if (options.pr !== undefined) {
				if (options.role === "advice") return show(ADVICE[size], null);
				return settle(iterating(options.pr, size), ({ arm, cohort, models }) =>
					show(models, arm !== null && cohort !== null ? { arm, cohort } : null),
				);
			}
			if (arm === undefined)
				return show(
					options.role === "review" ? REVIEWS[size].models : options.role === "advice" ? ADVICE[size] : WRITERS[size],
					null,
				);
			const entry = armEntry(arm, cohort!);
			if (typeof entry === "string") throw new UsageError(entry);
			show([entry], { arm, cohort: cohort! });
		});
}

/** What `quest review` and `quest review accept` take of a run. */
interface RunOptions {
	pr?: string;
	base?: string;
	branch?: string;
	harness?: ReviewHarness;
	model?: string;
	effort?: string;
	size?: Size;
	responses?: string;
	fresh?: boolean;
	accept?: string;
	json?: boolean;
	ifNeeded?: boolean;
}

/** Queues the sessions a review starts, for a records flush. */
function sessionQueue({ flushRecords, warn }: Cli) {
	const started: Started[] = [];
	return {
		add: (session: Started) => void started.push(session),
		/**
		 * Queue them once the round's record names its PR, so a flush never reads one as ordinary work, nor credits a
		 * stranger fork's PR on the same branch name. `flush` asks for one even with none to queue.
		 */
		send(record: Recorded | undefined, flush = false): void {
			const recorded = record !== undefined && "url" in record ? record : undefined;
			let any = flush;
			for (const session of started.splice(0)) {
				// Only the dashboard loses a session that is not queued, so it never fails the round.
				try {
					const queued = queue(
						{ ...session, pull: recorded?.url ?? null, ...(recorded?.fork && { base: recorded.fork }) },
						process.env,
					);
					for (const notice of queued.notices) warn(notice.replace(/^quest: /, ""));
					any ||= queued.queued;
				} catch (error) {
					warn(`cannot queue this session's record: ${message(error)}`);
				}
			}
			if (any) flushRecords();
		},
	};
}

/** Run `work` until it settles or a signal stops it and what it started, and leave its exit code. */
function interruptible(cli: Cli, work: (signal: AbortSignal) => Promise<number>): void {
	const cancel = interrupts();
	cli.outcome.pending = work(cancel.signal)
		.catch((error: unknown) => {
			if (!cancel.signal.aborted) return cli.fail(error);
			cli.warn(`review stopped by ${requested(cancel.signal)}`);
			return cancelled(cancel.signal);
		})
		.finally(cancel.close);
}

/** Review or accept as `options` say, record it, and print the report. */
async function runReview(cli: Cli, options: RunOptions, signal: AbortSignal): Promise<number> {
	const { claimDependencies, out, postingDeps, print, printJson, readDeps, root, warn } = cli;
	const deps = claimDependencies(signal);
	const selected = options.pr === undefined ? undefined : await selectPull(root(), options.pr, options.base, deps);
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
			async (pull) => (await pullRequestStatuses([named(pull)], await readDeps(named(pull), undefined, signal)))[0]!,
			async (pull, reviewed) => failedSince(await deps.reader(named(pull)), named(pull), reviewed),
			async (pull) => (await readSnapshots(await deps.reader(named(pull)), [named(pull)]))[0]!.body,
			signal,
		);
		if (why !== null) {
			const next = `next done: no round ran, since ${why}`;
			if (options.json) printJson(coveredOutput, { covered: why, disposition: "done", recordError: null, next });
			else print(next);
			return 0;
		}
	}

	// Decided once, before the round: a PR's own build never records its own review, whatever it finds.
	const own = runsFromCheckout(root(), out.entry) || (selected !== undefined && runsFromHead(selected.head, out.entry));
	const sessions = sessionQueue(cli);
	let queuedReview = false;
	let record: Recorded | undefined;
	try {
		return await review(
			{ ...options, selected, root: root(), own, signal },
			{
				env: process.env,
				transport: out.transport,
				warn,
				models: (dir, base, branch) => pullModels(dir, base, branch, github),
				progress: (pull) => reviewedPull(pull, { env: process.env, fetch, warn }),
				// Check where the review can be recorded before a reviewer spends a round.
				posting: own ? undefined : (dir, base, branch, baseSha) => requirePosting(dir, base, branch, baseSha, github),
				// Keep checkout-only runs possible without a forge login.
				merged: own ? undefined : (pull) => pullMerged(pull, github),
				// Only a named PR requires a forge lookup for a checkout's own build.
				author: own && !selected ? undefined : (dir, base, branch) => reviewAuthor(dir, base, branch, github),
				...(own && {
					identify: (dir: string, base: string, branch: string) => pullOn(dir, base, branch, github).catch(() => null),
				}),
				queue: sessions.add,
			},
			async (reviewed, store) => {
				// The rounds are saved either way, so their report prints before a failed record.
				let recordError: string | null = null;
				let recordCause: unknown;
				try {
					record = own
						? { skipped: OWN_REVIEW }
						: await commitReview(root(), reviewed, store, {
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
					recordCause = error;
					recordError = message(error);
				}
				const { disposition, next } = conclusion(reviewed, record, recordError);
				if (options.json)
					printJson(reviewOutput, {
						disposition,
						rounds: reviewed.rounds,
						tallies: reviewed.tallies,
						level: reviewed.level,
						skipped: reviewed.skipped,
						unneeded: reviewed.unneeded ?? null,
						decisions: reviewed.decisions ?? [],
						askFirst: reviewed.askFirst ?? null,
						accepted: reviewed.accepted ?? null,
						stalled: reviewed.stallReason !== undefined,
						stallReason: reviewed.stallReason ?? null,
						record: record ?? null,
						recordError,
						next,
					});
				else {
					for (const line of roundLines(reviewed)) print(line);
					if (record !== undefined) print(recordLine(record));
					print(next);
				}
				if (recordError !== null) {
					const code = cli.fail(
						new Error(`the round finished, but recording it failed: ${recordError}`, { cause: recordCause }),
						"stdout has the finished round, which is saved but not recorded on the PR",
					);
					return signal.aborted ? cancelled(signal) : code;
				}
				if (disposition !== "unrecorded") return 0;
				return signal.aborted ? cancelled(signal) : 1;
			},
		);
	} finally {
		sessions.send(record, queuedReview);
	}
}

/** Where a round went, on one line. */
function recordLine(record: Recorded): string {
	if (!("url" in record)) return `record skipped: ${record.skipped}`;
	const { url, status, post } = record;
	const unset =
		status === undefined
			? ""
			: "skipped" in status
				? `; status skipped: ${status.skipped}`
				: `; status refused: ${status.refused}`;
	return `record ${url}${unset}${post === undefined ? "" : `; post skipped: ${post.skipped}`}`;
}

/** A reviewer given as `harness/model/effort`. */
function seatArgument(value: string): ReviewModel {
	const { harness: named, model, effort } = entryArgument(value);
	const harness = REVIEW_HARNESSES.find((each) => each === named);
	if (harness === undefined)
		throw new InvalidArgumentError(`${named} never reviews; use ${REVIEW_HARNESSES.join(" or ")}`);
	return { harness, model, effort: effortLevel(effort) };
}

/** Help for the exit codes a run and an acceptance share. */
const RECORDED = "0 once GitHub attests the result, 1 when it does not, as `next stop` explains, or for other failures";

/** Register `quest review`. */
export function registerReview(cli: Cli): void {
	const { argv, print, printJson, program, root, warn } = cli;
	// Its subcommands share flag names with it, so it reads its own only before theirs. Commander sorts names from flags
	// at the root first, which must stop there too.
	if (reviews(argv)) program.enablePositionalOptions();
	const command = program
		.command("review")
		.summary("Have the models its size seats review the committed branch, read-only")
		.description(
			"Review the committed, pushed branch, or the open GitHub PR named without checking it out here, against its base, " +
				"read-only, and set the result as " +
				"the head's quest review commit status. An XS or S PR, one that changes only quests or Markdown but no agent instructions, " +
				"or a drawn quarter of M PRs seats one reviewer. A larger one, a contributor's, " +
				"or one that changes workflows, actions, or CODEOWNERS seats two of different families; " +
				"`quest models <size> --role review` prints them, and `quest admit --probe` whether each can run here. " +
				"Run an installed quest: a PR's own build reviews " +
				"but records nothing.\n\n" +
				"Round 1 reads the whole change. A later round takes --responses with your fix or refutation for " +
				"each finding, then checks those and what changed, skipping the second reviewer while the " +
				"diff touches no file it has not read, unless the PR is a contributor's or changes " +
				"workflows, actions, or CODEOWNERS. High and medium findings hold the head; notes do not. " +
				"--if-needed first asks whether a round is due. None is when a review with nothing open or flagged counts on the pushed head, or when a writer's PR has since gained only documentation or comments.\n\n" +
				"Reviews of one branch or PR take turns, and a rerun reuses each round a stopped run finished on the same head.\n\n" +
				"The last line names your next step, which --json gives as disposition:\n" +
				"  next respond   Fix or refute the findings, then run again with --responses\n" +
				"  next escalate  Rounds stopped converging: ask the maintainer before another (respond, with stalled)\n" +
				"  next done      The head passed\n" +
				"  next stop      Nothing counts yet, for the reason given (unrecorded)\n\n" +
				"A repository whose AGENTS.md names other reviewers passes --harness, --model, and --effort. A " +
				"--harness run alone cannot pass a head that needs two reviewers.\n\n" +
				`Exits ${RECORDED}, 2 for invalid arguments, and 3 when refused: by a checkout or PR that cannot be reviewed as it ` +
				"stands, a provider's content policy, or too few reviewers able to run, naming each and why.\n\n" +
				`${DOCS}/review.md`,
		)
		.enablePositionalOptions()
		.argument("[pr]", "GitHub PR URL or number to review without checking it out here (default: this branch)")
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
			).conflicts(["new", "responses"]),
		)
		.option(
			"--branch <name>",
			"Branch whose review session to continue, instead of the checked-out one or its upstream",
		)
		.addOption(new JsonOption(reviewOutput, "Print one JSON object, whose fields `quest schema review` prints"))
		.action((pr: string | undefined, { new: fresh, ...options }: Omit<RunOptions, "pr"> & { new?: boolean }) => {
			if (pr !== undefined && options.branch !== undefined)
				throw new UsageError("a named PR has its own review session, so it takes no --branch");
			const responses =
				options.responses === undefined
					? undefined
					: readFileSync(options.responses === "-" ? 0 : options.responses, "utf8");
			interruptible(cli, (signal) => runReview(cli, { ...options, pr, fresh, responses }, signal));
		});
	/** Refuse `quest review`'s own options before a subcommand's name, which would otherwise be dropped. */
	const alone = (name: string) => {
		const given = command.options.filter((each) => command.getOptionValueSource(each.attributeName()) !== undefined);
		if (given.length > 0)
			throw new UsageError(`quest review ${name} takes no ${given.map((each) => each.long).join(", ")} before it`);
	};
	command
		.command("accept")
		.summary("Accept the head's open findings for the maintainer's reason, running no reviewer")
		.description(
			"Accept the findings the last round of the checked-out branch, or of the open GitHub PR named, left open, and set " +
				"the head's quest review commit status to success. Only the user's own pick to accept them allows it, which " +
				"--user-asked attests; a pick to merge is none.\n\n" +
				`Exits ${RECORDED}, 2 for invalid arguments, and 3 when refused, as when no counting round reviewed this diff ` +
				"or none of its findings is open.\n\n" +
				`${DOCS}/review.md`,
		)
		.argument("[pr]", "GitHub PR URL or number (default: this branch's)")
		.requiredOption("--reason <text>", "The maintainer's reason", nonEmpty)
		.option("--user-asked", "Attest that the user picked accepting these findings")
		.addOption(new JsonOption(reviewOutput, "Print one JSON object, whose fields `quest schema review accept` prints"))
		.action((pr: string | undefined, options: { reason: string; userAsked?: boolean; json?: boolean }) => {
			alone("accept");
			const accept = options.reason.replace(/\s+/g, " ").trim();
			if (accept === "") throw new UsageError("--reason needs the maintainer's reason");
			if (!options.userAsked)
				throw new UsageError(
					"accepting findings needs the user's explicit pick; pass --user-asked only if they asked for it in their own words",
				);
			interruptible(cli, (signal) => runReview(cli, { pr, accept, json: options.json }, signal));
		});
	command
		.command("range")
		.summary("Have one reviewer audit a commit range, recording nothing on GitHub")
		.description(
			"Have one reviewer read what --head changes from its merge base with --base, under --base's instructions and " +
				"REVIEW.md, in a private checkout. It fetches nothing, resumes and saves no review session, and sets no status, " +
				"so its findings are for you alone.\n\n" +
				"Exits 0 once the reviewer finishes, whatever it found, 2 for invalid arguments, 3 when refused or the reviewer " +
				"cannot run, and 1 for other failures.\n\n" +
				`${DOCS}/review.md`,
		)
		.requiredOption("--base <sha>", "Commit the change is read against", nonEmpty)
		.requiredOption("--head <sha>", "Commit to audit", nonEmpty)
		.requiredOption("--seat <harness/model/effort>", "The reviewer to run", seatArgument)
		.addOption(new JsonOption(audit, "Print one JSON object, whose fields `quest schema review range` prints"))
		.action((options: { base: string; head: string; seat: ReviewModel; json?: boolean }) => {
			alone("range");
			const { json, ...range } = options;
			interruptible(cli, async (signal) => {
				const sessions = sessionQueue(cli);
				try {
					const found = await auditRange(
						{ ...range, root: root(), signal },
						{ env: process.env, transport: cli.out.transport, queue: sessions.add, warn },
					);
					if (json) printJson(audit, found);
					else for (const line of auditLines(found)) print(line);
					return 0;
				} finally {
					sessions.send(undefined);
				}
			});
		});
}
