// `quest review`: have the models a size seats review the committed branch.

import { readFileSync } from "node:fs";
import { InputError } from "@kixel-ai/quest-core/errors";
import { SIZES, type Size } from "@kixel-ai/quest-protocol/constants";
import { Option } from "commander";
import { REVIEW_HARNESSES, type ReviewHarness } from "../review/harness";
import type { Recorded } from "../review/record";
import type { Started } from "../review/types";
import type { Fork } from "../telemetry/sessions";
import { effortLevel } from "./arguments";
import { type Cli, DOCS, JsonOption, UsageError } from "./cli";

/** quest review's exit code for `error`: 2 for a usage error, 3 when no reviewer could run, else 1. */
async function reviewFailure({ out, warn }: Cli, error: unknown): Promise<number> {
	const { ReviewerUnavailableError, ReviewInputError, ReviewOutageError } = await import("../review/errors");
	const outage = error instanceof ReviewerUnavailableError || error instanceof ReviewOutageError;
	if (error instanceof ReviewInputError || error instanceof InputError || outage) {
		out.stderr(`error: ${error.message}\n`);
		return outage ? 3 : 2;
	}
	warn(error instanceof Error ? error.message : String(error));
	return 1;
}

/** Register `quest review`. */
export function registerReview(cli: Cli): void {
	const { flushRecords, forge, out, outcome, postingDeps, print, printJson, program, root, warn } = cli;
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
		.addOption(
			new JsonOption(
				async () => (await import("../review/output")).reviewOutput,
				"Print one JSON object, whose fields `quest schema review` prints",
			),
		)
		.action(
			async (options: {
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
					const { readiness, reviewerEntries, reviewersOutput } = await import("../review/host");
					outcome.pending = readiness(process.env, out.transport).then(
						(harnesses) => {
							const reviewers = reviewerEntries();
							if (options.json) printJson(reviewersOutput, { reviewers, harnesses });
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
				const { OWN_REVIEW, runsFromCheckout, runsFromHead } = await import("../ci/own-build");
				const { readSnapshots } = await import("@kixel-ai/quest-github/hold");
				const { failedSince } = await import("@kixel-ai/quest-github/review-trust");
				const { pullRequestStatuses } = await import("@kixel-ai/quest-github/status");
				const { covered } = await import("../review/covered");
				const { runOutput, coveredOutput } = await import("../review/output");
				const { queueReview } = await import("../review/queue");
				const { pullMerged, pullModels, pullOn, recordRounds, requirePosting, reviewAuthor, selectPull } = await import(
					"../review/record"
				);
				const { nextStep, roundLines } = await import("../review/report");
				const { review } = await import("../review/review");
				const { reviewedPull } = await import("../telemetry/pr-state");
				const { queue } = await import("../telemetry/queue");
				const { claimDependencies, readDeps } = await forge();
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
				outcome.pending = run().then(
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
						if (failure === undefined)
							return (status !== undefined && "refused" in status) || (accepted && !attested) ? 1 : 0;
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
