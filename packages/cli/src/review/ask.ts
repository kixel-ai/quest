// One question put to the first of several ranked models that can answer it.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Captured } from "../telemetry/sessions";
import {
	ProviderRefusal,
	ReviewDeclinedError,
	ReviewerUnavailableError,
	ReviewFailure,
	ReviewInputError,
	ReviewLimitError,
	type Skip,
	skipFor,
	UnansweredError,
	UnreviewedError,
	UnrunError,
} from "./errors";
import type { Context, Reply } from "./harnesses/types";
import { DIFF_FLAGS, emptyTree, modelDiff } from "./history";
import type { Model, ReviewModel } from "./models";
import { type Cli, prepare, reported, saveSchema, turn } from "./runner";
import type { Usage } from "./types";
import { replied } from "./verdict";

/** A one-turn question to a model in a new session, answered in `schema`. */
export interface Question<T = unknown, E extends Model = ReviewModel> {
	/** Where its CLI runs, and where the schema file is saved. */
	cwd: string;
	dir: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	instructions: string;
	schema: object;
	prompt: string;
	/** The tools Claude may call; a reviewer's by default. */
	tools?: string;
	/** A directory outside `cwd` that a Claude model may read, which the prompt names files in, and `ranges`' diffs go to. */
	readable?: string;
	/** Whether the change's author can push to the base; see {@link Context.trusted}. */
	trusted?: boolean;
	/** The head a CLI with no shell reads an export of, and each `git diff` range the prompt names, as it names it. */
	head?: string;
	ranges?: string[];
	/** Who answers and what for, as `advisor` and `advise`, for errors. */
	who: string;
	task: string;
	/** Filled with each turn's spend as it ends, so a caller still counts it when the question throws. */
	spent?: Answer<unknown, E>["spent"];
	/** Filled with each model that passed the question on and why, in the order they were asked, even when none answers. */
	skipped?: Skip[];
	/** Whether a turn that fails, as on a dropped connection, passes the question to the next model, as an unusable reply does. */
	failover?: boolean;
	/** Clock for per-attempt timestamps; defaults to `Date.now`. */
	now?: () => number;
	/** The reply's value, throwing when it is unusable, which passes the question to the next model. */
	parse(value: unknown): T;
}

/**
 * A question's answer: the model that gave it, its session, the parsed reply, and the tokens it reported, with every
 * turn that replied, unusable ones first, so a caller can count what the question cost.
 */
export interface Answer<T = unknown, E extends Model = ReviewModel> {
	entry: E;
	session: string;
	value: T;
	usage: Omit<Usage, "turn"> | null;
	spent: {
		entry: E;
		usage: Omit<Usage, "turn"> | null;
		session?: string;
		start: number;
		end: number;
		captured?: Captured;
	}[];
}

/**
 * Ask the first of `entries` that can run: one that is logged out, has its login rejected, or hit its usage limit
 * passes the question to the next, since each answers the same prompt.
 */
export async function ask<T, E extends Model = ReviewModel>(
	entries: readonly E[],
	question: Question<T, E>,
): Promise<Answer<T, E>> {
	const schemaFile = saveSchema(question.dir, question.schema);
	// Each range's diff as a review writes it, for a model that reads the checkout rather than an export, since a plain
	// `git diff` follows the head's .gitattributes and .gitmodules, which can blank a file or hide a submodule update.
	const readable = question.readable;
	const ranges = readable === undefined ? [] : (question.ranges ?? []);
	const empty = ranges.length > 0 ? emptyTree(question.cwd) : "";
	const diffs = ranges.map((range, index) => {
		const file = join(readable!, `diff-${index + 1}.diff`);
		modelDiff(question.cwd, empty, ["--patch", `--output=${file}`, ...range.split(" ")]);
		return ` \`${file}\` holds \`git diff ${range}\`.`;
	});
	const diffNote =
		diffs.length === 0
			? ""
			: `Read the change from these files, written with \`git --attr-source=<empty tree> diff ${DIFF_FLAGS.join(" ")}\`, ` +
				`never a plain \`git diff\`, \`git show\`, or \`git log -p\`:${diffs.join("")}\n\n`;
	const failures: (ReviewInputError | ReviewerUnavailableError)[] = [];
	const skipped = question.skipped ?? [];
	const spent = question.spent ?? [];
	const now = question.now ?? Date.now;
	for (const entry of entries) {
		const attemptStart = now();
		let reply: Reply;
		let cli: Cli | undefined;
		try {
			cli = await prepare(entry.harness, question.cwd, question.env, question.signal, entry.model, question.now);
			const context: Context = {
				// A question reviews no range.
				mergeBase: "",
				root: question.cwd,
				instructions: question.instructions,
				model: entry.model,
				effort: entry.effort,
				schema: question.schema,
				schemaFile,
				...(question.tools !== undefined && { tools: question.tools }),
				...(question.readable !== undefined && { readable: question.readable }),
				...(question.trusted !== undefined && { trusted: question.trusted }),
				...(question.head !== undefined && { head: question.head }),
				...(question.ranges !== undefined && { ranges: question.ranges }),
				...(cli.codexRoute && { codexRoute: cli.codexRoute }),
				env: cli.env,
			};
			reply = await turn(
				cli,
				// An export's CLI names its own copies of the diffs.
				cli.reviewer.ask(
					context,
					randomUUID(),
					cli.reviewer.isolated ? question.prompt : `${diffNote}${question.prompt}`,
				),
				question.cwd,
				entry.model,
				question.who,
			);
		} catch (error) {
			// A turn that failed after opening its session still spent tokens (or has unknown spend), except an isolated
			// `agy` 429 quota rejection that reported no tokens and leaves no transcript to recover.
			if (cli?.failed !== undefined) {
				const usage = reported(cli.failedUsage) ? cli.failedUsage : null;
				if (!(entry.harness === "agy" && error instanceof ReviewLimitError && usage === null)) {
					const attemptEnd = Math.max(attemptStart, now());
					spent.push({
						entry,
						usage,
						session: cli.failed,
						start: attemptStart,
						end: attemptEnd,
						captured: cli.failedCaptured,
					});
				}
			}
			if (error instanceof ReviewerUnavailableError) {
				failures.push(error);
				skipped.push(skipFor(entry, error));
			} else if (error instanceof UnreviewedError) {
				const declined = new ReviewDeclinedError(entry.harness, error.message, error.rationale);
				failures.push(declined);
				skipped.push(skipFor(entry, declined));
			} else if (!(error instanceof ProviderRefusal) && question.failover && !question.signal?.aborted) {
				failures.push(new ReviewInputError(`${entry.harness} ${entry.model}: ${(error as Error).message}`));
				skipped.push({
					...entry,
					reason: "failed",
					...(error instanceof ReviewFailure && { detail: error.summary }),
				});
			} else throw error;
			continue;
		}
		const usage = reported(reply.usage) ? reply.usage : null;
		const attemptEnd = Math.max(attemptStart, now());
		spent.push({
			entry,
			usage,
			start: attemptStart,
			end: attemptEnd,
			...(reply.session !== undefined && { session: reply.session }),
			...(reply.captured && { captured: reply.captured }),
		});
		// A model that answered with no session, or unusably, passes the question on like one that could not run.
		let value: T;
		try {
			if (reply.session === undefined)
				throw new ReviewFailure("missing session", `it did not report the ${question.who}'s session`);
			value = question.parse(replied(reply, `the ${question.who}'s reply`));
		} catch (error) {
			failures.push(new ReviewInputError(`${entry.harness} ${entry.model}: ${(error as Error).message}`));
			skipped.push({
				...entry,
				reason: "unusable reply",
				...(error instanceof ReviewFailure && { detail: error.summary }),
			});
			continue;
		}
		return { entry, session: reply.session!, value, usage, spent };
	}
	throw unanswered(failures, question, spent);
}

/**
 * Why no model answered: the usage limit that resets first when every one whose CLI is installed hit its own, so a
 * caller waits for the earliest, else an {@link UnrunError} when none could run at all, else each model's reason.
 */
function unanswered(
	failures: (ReviewInputError | ReviewerUnavailableError)[],
	{ who, task }: Question<unknown, Model>,
	spent: Answer<unknown, Model>["spent"],
): Error {
	const limits = failures.filter((each) => each instanceof ReviewLimitError);
	// A CLI the user never installed, or one this host cannot run, is no reason the question went unanswered, so only
	// the rest count.
	const blocking = failures.filter(
		(each) =>
			!(
				each instanceof ReviewerUnavailableError &&
				(each.reason === "not installed" || each.reason === "not supported")
			),
	);
	// Every model at its limit replied to nothing, so nothing was spent.
	if (limits.length > 0 && limits.length === blocking.length)
		return limits.sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity))[0]!;
	const message = `no ${who} could ${task}: ${failures.map((each) => each.message).join("; ")}`;
	// No model could run at all, as when every installed CLI is logged out: an outage the user signs in to clear, not a
	// mistake in the arguments.
	const down = failures.filter((each) => each instanceof ReviewerUnavailableError);
	if (down.length > 0 && down.length === failures.length) return new UnrunError(down[0]!, message, spent);
	return new UnansweredError(message, spent);
}
