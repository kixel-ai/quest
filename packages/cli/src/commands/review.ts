import { readFileSync } from "node:fs";
import { SIZES } from "@kixel-ai/quest-protocol/constants";
import { InvalidArgumentError, Option } from "commander";
import { REVIEW_HARNESSES } from "../review/harness";
import type { ReviewModel } from "../review/models";
import { entryArgument } from "../telemetry/route-command";
import { effortLevel, nonEmpty, requireUserAsked, reviews } from "./arguments";
import { type Cli, DOCS, JsonOption, UsageError } from "./cli";
import type { RunOptions } from "./review-run";

/** A reviewer given as `harness/model/effort`. */
function seatArgument(value: string): ReviewModel {
	const { harness: named, model, effort } = entryArgument(value);
	const harness = REVIEW_HARNESSES.find((each) => each === named);
	if (harness === undefined)
		throw new InvalidArgumentError(`${named} never reviews; use ${REVIEW_HARNESSES.join(", ")}`);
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
				"the head's quest review commit status. An XS or S PR, or one that changes only quests or Markdown but no agent instructions, " +
				"seats one reviewer. A larger one, a contributor's, " +
				"or one that changes workflows, actions, or CODEOWNERS seats two of different families; " +
				"`quest models <size> --role review` prints them, and `quest admit --probe` whether each can run here. " +
				"Run an installed quest: a PR's own build reviews " +
				"but records nothing.\n\n" +
				"Round 1 reads the whole change. A later round takes --responses with your fix or refutation for " +
				"each finding, then checks those and what changed, skipping the second reviewer while the " +
				"diff touches no file it has not read, unless the PR is a contributor's or changes " +
				"workflows, actions, or CODEOWNERS. High and medium findings hold the head; notes do not. " +
				"--if-needed skips a round when a settled review covers the pushed head. On a writer's PR the review must attest the Ask first gates.\n\n" +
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
		.addOption(new Option("--size <size>", "Set the PR's size at or above its review floor").choices(SIZES))
		.option("--responses <file>", "The author's responses to the last round's findings; - reads stdin")
		.option("--new", "Start a new review session instead of resuming the branch's")
		.addOption(
			new Option("--if-needed", "Skip a round when a settled review covers the pushed head").conflicts([
				"new",
				"responses",
			]),
		)
		.option(
			"--branch <name>",
			"Branch whose review session to continue, instead of the checked-out one or its upstream",
		)
		.addOption(
			new JsonOption(
				async () => (await import("./review-run")).reviewOutput,
				"Print one JSON object, whose fields `quest schema review` prints",
			),
		)
		.action(async (pr: string | undefined, { new: fresh, ...options }: Omit<RunOptions, "pr"> & { new?: boolean }) => {
			const { runReview, interruptible } = await import("./review-run");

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
		.summary("Accept the head's open findings for a maintainer or orchestrator reason, running no reviewer")
		.description(
			"Accept the findings the last round of the checked-out branch, or of the open GitHub PR named, left open, and set " +
				"the head's quest review commit status to success. Pass --user-asked to attest the user's explicit pick (a pick to " +
				'merge is none), or --orchestrator when the base\'s quest.toml sets [repo] decisions = "orchestrator" (never on ' +
				"contributor PRs, PRs that change protected paths, quest.toml, or agent rules, ones whose review tripped the " +
				"trust_boundary or irreversible Ask first gate, ones that drop a quest (quest_drop), or any PR when that " +
				'quest.toml sets [repo] review = "guarded").\n\n' +
				`Exits ${RECORDED}, 2 for invalid arguments, and 3 when refused, as when no counting round reviewed this diff ` +
				"or none of its findings is open.\n\n" +
				`${DOCS}/review.md`,
		)
		.argument("[pr]", "GitHub PR URL or number (default: this branch's)")
		.requiredOption("--reason <text>", "The reason for accepting the open findings", nonEmpty)
		.addOption(
			new Option("--user-asked", "Attest that the user picked accepting these findings").conflicts("orchestrator"),
		)
		.addOption(
			new Option(
				"--orchestrator",
				'Accept findings as the orchestrator (requires [repo] decisions = "orchestrator" in the base\'s quest.toml)',
			).conflicts("userAsked"),
		)
		.addOption(
			new JsonOption(
				async () => (await import("./review-run")).reviewOutput,
				"Print one JSON object, whose fields `quest schema review accept` prints",
			),
		)
		.action(
			async (
				pr: string | undefined,
				options: { reason: string; userAsked?: boolean; orchestrator?: boolean; json?: boolean },
			) => {
				const { runReview, interruptible } = await import("./review-run");

				alone("accept");
				const accept = options.reason.replace(/\s+/g, " ").trim();
				if (accept === "") throw new UsageError("--reason needs a reason");
				if (!options.userAsked && !options.orchestrator)
					throw new UsageError(
						'accepting findings needs the user\'s explicit pick; pass QUEST_USER_ASKED=1 quest review accept --user-asked only if they asked for it in their own words (or --orchestrator under [repo] decisions = "orchestrator")',
					);
				if (options.userAsked) requireUserAsked(process.env, "quest review accept --user-asked");
				const acceptedBy = options.orchestrator ? "orchestrator" : "maintainer";
				interruptible(cli, (signal) => runReview(cli, { pr, accept, acceptedBy, json: options.json }, signal));
			},
		);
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
		.addOption(
			new JsonOption(
				async () => (await import("../review/audit")).audit,
				"Print one JSON object, whose fields `quest schema review range` prints",
			),
		)
		.action(async (options: { base: string; head: string; seat: ReviewModel; json?: boolean }) => {
			const { audit, auditRange } = await import("../review/audit");
			const { auditLines } = await import("../review/report");

			const { sessionQueue, interruptible } = await import("./review-run");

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
