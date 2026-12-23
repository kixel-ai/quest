// What a reviewer host runs: one named reviewer on a commit range already in a local repository, offline and keeping
// nothing, and which of the reviewers `quest` ships this host can run.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { SIZES } from "@kixel-ai/quest-core";
import { git } from "../sys/git";
import { ReviewerUnavailableError, ReviewInputError, ReviewLimitError } from "./errors";
import { exportHead } from "./export";
import { REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import type { Context } from "./harnesses/types";
import { emptyTree, requireAttrSource, roundDiff } from "./history";
import { baseRules, instructionsPrompt } from "./instructions";
import { REVIEWS, type ReviewModel } from "./models";
import { workspace } from "./process";
import { freshRound } from "./round";
import { prepare, saveSchema } from "./runner";
import { type Finding, located, type Usage, type Verdict } from "./types";
import { schema } from "./verdict";

/** Every reviewer any level seats, once each, in level order. */
export function reviewerEntries(): ReviewModel[] {
	const entries = new Map<string, ReviewModel>();
	for (const entry of SIZES.flatMap((level) => REVIEWS[level].models)) {
		const key = `${entry.harness} ${entry.model} ${entry.effort}`;
		if (!entries.has(key)) entries.set(key, entry);
	}
	return [...entries.values()];
}

/**
 * Why a harness cannot run: its CLI is `missing`, it is `logged-out` (or its login or gateway credential is refused),
 * this host or install cannot run it as quest runs it (`unsupported`: it cannot be confined, its routing config is one
 * quest cannot carry, or its command line is too long), its model is `limited` until `resets` (ISO 8601 UTC, or
 * null when the CLI named no reset), or it is otherwise `unavailable`, as when its provider cannot be reached.
 */
export type Unavailable =
	| { harness: ReviewHarness; state: "limited"; model: string; resets: string | null; error: string }
	| { harness: ReviewHarness; state: "missing" | "logged-out" | "unsupported" | "unavailable"; error: string };

/** Whether a harness can run here, as `quest review --reviewers` reports it. */
export type Readiness = { harness: ReviewHarness; state: "ready" } | Unavailable;

/** `error` as the state a reviewer host reads. */
export function unavailable(error: ReviewerUnavailableError): Unavailable {
	const harness = error.harness as ReviewHarness;
	if (error instanceof ReviewLimitError) {
		const resets = error.until === null ? null : new Date(error.until).toISOString().replace(/\.\d{3}Z$/, "Z");
		return { harness, state: "limited", model: error.model, resets, error: error.message };
	}
	const state =
		error.reason === "not installed"
			? "missing"
			: error.reason === "logged out" ||
					error.reason === "login rejected" ||
					error.reason === "gateway without credential"
				? "logged-out"
				: error.reason === "not supported"
					? "unsupported"
					: "unavailable";
	return { harness, state, error: error.message };
}

/**
 * Whether each reviewing harness can run on this host, as a round prepares it, with no model call: its CLI is
 * installed, logged in, and confinable, which for Codex on native Windows means its sandbox starts a command.
 */
export async function readiness(env: NodeJS.ProcessEnv): Promise<Readiness[]> {
	return Promise.all(
		REVIEW_HARNESSES.map(async (harness): Promise<Readiness> => {
			let dir: string | undefined;
			try {
				dir = workspace({}, env, harness);
				await prepare(harness, dir, env);
				return { harness, state: "ready" };
			} catch (error) {
				if (error instanceof ReviewerUnavailableError) return unavailable(error);
				throw error;
			} finally {
				if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
			}
		}),
	);
}

export interface RangeOptions {
	/** The repository holding both commits, bare or not. */
	root: string;
	/** The commit whose merge base with `head` the change starts from. */
	base: string;
	head: string;
	reviewer: ReviewModel;
}

/** One reviewer's review of a commit range, which nothing saves or posts. */
export interface RangeReview extends Pick<Verdict, "score" | "rationale" | "recommendation"> {
	reviewer: ReviewModel;
	base: string;
	mergeBase: string;
	head: string;
	usage: Usage[];
	/** What holds the head: each finding rated above low. */
	findings: Finding[];
	/** What the reviewer rated low. */
	notes: Finding[];
}

/** `rev` as a commit in `root`, which must already hold it, since nothing is fetched. */
function commit(root: string, rev: string, flag: string): string {
	try {
		return git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
	} catch {
		throw new ReviewInputError(
			`${flag} ${rev} names no commit in ${root}; fetch it first, since the review reads no remote`,
		);
	}
}

/**
 * Review `mergeBase..head` with the named reviewer alone, in a new session, offline: no fetch, PR, sign-in, or level,
 * and no review session, record, or checkout left behind. The reviewer reads a temporary copy of the head in a scratch
 * repository that borrows `root`'s objects (see `exportHead`), and follows the base's instructions and REVIEW.md, as a
 * branch's round does.
 */
export async function reviewRange(options: RangeOptions, env: NodeJS.ProcessEnv): Promise<RangeReview> {
	const { reviewer: picked } = options;
	let inside: string;
	try {
		inside = git(options.root, ["rev-parse", "--is-inside-work-tree"]);
	} catch {
		throw new ReviewInputError(`${options.root} is not a Git repository`);
	}
	// A checkout's rules are read from its top, wherever in it --root points, as a branch's round reads them.
	const root = inside === "true" ? git(options.root, ["rev-parse", "--show-toplevel"]) : options.root;
	requireAttrSource();
	const base = commit(root, options.base, "--base");
	const head = commit(root, options.head, "--head");
	let mergeBase: string;
	try {
		mergeBase = git(root, ["merge-base", base, head]);
	} catch {
		throw new ReviewInputError(`${head} shares no history with ${base}`);
	}
	// A reviewer would spend a session finding nothing, as when the base was given for the head.
	if (mergeBase === head) throw new ReviewInputError(`${base} already holds ${head}, so the range has no change`);
	const empty = emptyTree(root);
	const { files, rules } = baseRules(root, base, mergeBase, head);

	const dir = workspace({}, env, picked.harness);
	try {
		// The login check runs in the workspace, not the head's files, and before the head is written, so a reviewer
		// that cannot run fails first.
		const cli = await prepare(picked.harness, dir, env, undefined, picked.model);
		const checkout = cli.reviewer.isolated ? root : join(dir, "checkout");
		if (!cli.reviewer.isolated) exportHead(root, head, checkout, "keep");
		const replySchema = schema(0);
		const readable = join(dir, "diff");
		mkdirSync(readable);
		const context: Context = {
			mergeBase,
			root: checkout,
			instructions: instructionsPrompt(base, files),
			model: picked.model,
			effort: picked.effort,
			schema: replySchema,
			schemaFile: saveSchema(dir, replySchema),
			env: cli.env,
			...(cli.codexRoute && { codexRoute: cli.codexRoute }),
			readable,
			...(cli.reviewer.isolated && { head, ranges: [], isolatedDir: {} }),
		};
		const diff = roundDiff(context, empty, "change.patch", `${mergeBase}..${head}`);
		const { checked, usage } = await freshRound({
			cli,
			harness: picked.harness,
			context,
			cwd: checkout,
			opening: {
				full: { base, mergeBase, head, empty, diff, rules, earlier: [] },
			},
			earlier: [],
		});
		const { score, rationale, recommendation, findings: all } = checked;
		return {
			reviewer: picked,
			base,
			mergeBase,
			head,
			usage,
			score,
			rationale,
			recommendation,
			findings: all.filter((finding) => finding.severity !== "low"),
			notes: all.filter((finding) => finding.severity === "low"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The plain report of a range review, in `quest review`'s line format. */
export function rangeLines(review: RangeReview): string[] {
	const flat = (text: string) => text.replace(/\s+/g, " ").trim();
	const { reviewer } = review;
	const lines = [
		`base ${review.base}`,
		`merge-base ${review.mergeBase}`,
		`head ${review.head}`,
		`reviewer ${reviewer.harness} ${reviewer.model} ${reviewer.effort}`,
		...review.usage.map((u) => `usage ${u.turn} input ${u.input} cached ${u.cached} output ${u.output}`),
		`score ${review.score} ${flat(review.rationale)}`,
		...(review.recommendation === null ? [] : [`recommendation ${flat(review.recommendation)}`]),
		`findings ${review.findings.length}`,
	];
	for (const [index, finding] of review.findings.entries())
		lines.push(
			"",
			`${index + 1}. ${finding.severity} ${located(finding)} ${finding.title}`,
			...finding.body.split("\n").map((l) => `  ${l}`),
		);
	if (review.notes.length > 0) lines.push("", `notes ${review.notes.length}`);
	for (const note of review.notes)
		lines.push("", `- ${located(note)} ${note.title}`, ...note.body.split("\n").map((l) => `  ${l}`));
	return lines;
}
