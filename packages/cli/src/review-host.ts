// What a reviewer host runs: one named reviewer on a commit range already in a local repository, offline and keeping
// nothing, and which of the reviewers `quest` ships this host can run.
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { SIZES } from "@kixel-ai/quest-core/core";
import { REVIEW_HARNESSES, type ReviewHarness } from "./agent";
import { git } from "./git";
import { REVIEWS, type ReviewModel } from "./models";
import {
	type Change,
	type Context,
	type Finding,
	REVIEWERS,
	ReviewInputError,
	ReviewLimitError,
	ReviewerUnavailableError,
	type Usage,
	type Verdict,
	baseInstructions,
	emptyTree,
	exists,
	instructionsPrompt,
	located,
	modelDiff,
	prepare,
	reportPrompt,
	reported,
	requireAttrSource,
	reviewPrompt,
	saveSchema,
	schema,
	show,
	turn,
	verdict,
	workspace,
} from "./review";

/** Every reviewer any level seats, once each, in level order. */
export function reviewerEntries(): ReviewModel[] {
	const entries = new Map<string, ReviewModel>();
	for (const level of SIZES)
		for (const entry of REVIEWS[level].models) {
			const key = `${entry.harness} ${entry.model} ${entry.effort}`;
			if (!entries.has(key)) entries.set(key, entry);
		}
	return [...entries.values()];
}

/**
 * Why a harness cannot run: its CLI is `missing`, it is `logged-out` (or its login or gateway credential is refused),
 * this host cannot run it `unconfinable` as quest sandboxes it, its model is `limited` until `resets` (ISO 8601 UTC, or
 * null when the CLI named no reset), or it is otherwise `unavailable`, as when its provider cannot be reached.
 */
export type Unavailable =
	| { harness: ReviewHarness; state: "limited"; model: string; resets: string | null; error: string }
	| { harness: ReviewHarness; state: "missing" | "logged-out" | "unconfinable" | "unavailable"; error: string };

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
					? "unconfinable"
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
 * Review `mergeBase..head` with the named reviewer alone, in a new session, offline: no fetch, PR, sign-in, level, or
 * classifier, and no session, record, or worktree left behind. The reviewer reads a temporary detached worktree of
 * the head, checked out with no attributes or hooks, and follows the base's instructions and REVIEW.md, as a branch's
 * round does.
 */
export async function reviewRange(options: RangeOptions, env: NodeJS.ProcessEnv): Promise<RangeReview> {
	const { root, reviewer: picked } = options;
	try {
		git(root, ["rev-parse", "--git-dir"]);
	} catch {
		throw new ReviewInputError(`${root} is not a Git repository`);
	}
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
	const change: Change = { base, mergeBase, head, empty };
	const changed = git(root, [
		"diff",
		"--name-only",
		"--no-renames",
		"--ignore-submodules=none",
		"-z",
		`${mergeBase}..${head}`,
	])
		.split("\0")
		.filter(Boolean);
	const files = baseInstructions(root, base, changed);
	const rules = exists(root, base, "REVIEW.md") ? { sha: base, text: show(root, base, "REVIEW.md") } : null;

	const dir = workspace({}, env, picked.harness);
	const checkout = join(dir, "checkout");
	let added = false;
	try {
		// No checkout yet, so no post-checkout hook runs; the reset writes the head's files with no attributes, so no
		// filter, such as Git LFS's smudge, reaches the network.
		git(root, ["worktree", "add", "--detach", "--no-checkout", "--quiet", checkout, head]);
		added = true;
		git(checkout, [`--attr-source=${empty}`, "reset", "--hard", "--quiet"]);

		const cli = await prepare(picked.harness, checkout, env);
		const replySchema = schema(0);
		const readable = join(dir, "diff");
		mkdirSync(readable);
		const patch = join(readable, "change.patch");
		modelDiff(root, empty, ["--patch", `--output=${patch}`, `${mergeBase}..${head}`]);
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
		};
		const usage: Usage[] = [];
		const step = async (call: Parameters<typeof turn>[1], phase: Usage["turn"]) => {
			const done = await turn(cli, call, checkout, picked.model);
			if (reported(done.usage)) usage.push({ turn: phase, ...done.usage });
			return done;
		};
		const reviewer = REVIEWERS[picked.harness];
		const opened = await step(
			reviewer.review(context, randomUUID(), reviewPrompt(change, `\`${patch}\``, rules)),
			"review",
		);
		if (opened.session === undefined) throw new Error(`${picked.harness} did not report its session`);
		const reply = await step(reviewer.resume(context, opened.session, reportPrompt(head)), "findings");
		const { score, rationale, recommendation, findings: all } = verdict(reply, 0);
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
		try {
			if (added) git(root, ["worktree", "remove", "--force", "--force", checkout]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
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
