// `quest review range`: one reviewer's reading of a commit range, which no branch, PR, or record holds.

import { dirname } from "node:path";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-core/reviews";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { git } from "../sys/git";
import { ReviewInputError, ReviewRefusal } from "./errors";
import { DIFF_FLAGS, emptyTree, requireAttrSource } from "./history";
import { baseRules } from "./instructions";
import { DEFAULT_SIZE, type ReviewModel } from "./models";
import { runSeats, SeatFailure } from "./seats";
import { lockScratch } from "./state";
import { decision, type ReviewDependencies, round } from "./types";
import { digest } from "./values";
import { isolatedSnapshot, reapAbandoned } from "./worktree";

const { reviewer, model, effort, session, usage, score, rationale, recommendation, findings, notes } = round.shape;

/** What `quest review range --json` prints. */
export const audit = s.object({
	/** The commits given, and the merge base the reviewer read the head's change from. */
	base: s.string(),
	mergeBase: s.string(),
	head: s.string(),
	reviewer,
	model,
	effort,
	session,
	usage,
	score,
	rationale,
	recommendation,
	findings,
	notes,
	decisions: s.array(decision),
	/** The `Ask first` gates the range trips; null when the reviewer judged none. */
	askFirst: s.nullable(s.array(s.enum(ASK_FIRST_GATES))),
});

/** One reviewer's verdict on a range. */
export type Audit = Infer<typeof audit>;

/** The range an audit reads, and the one reviewer that reads it. */
export interface AuditOptions {
	root: string;
	base: string;
	head: string;
	seat: ReviewModel;
	signal?: AbortSignal;
}

/**
 * Have one reviewer read what `head` changes from its merge base with `base`, under `base`'s instructions, in a private
 * checkout. Both commits must already be in the clone, since nothing is fetched. It saves no session and tells GitHub nothing.
 */
export async function auditRange(
	{ root: at, base: from, head: to, seat, signal }: AuditOptions,
	{ env, transport, queue, warn }: Pick<ReviewDependencies, "env" | "transport" | "queue" | "warn">,
): Promise<Audit> {
	const checkout = git(at, ["rev-parse", "--show-toplevel"]);
	requireAttrSource();
	reapAbandoned(checkout, env);
	const commit = (flag: string, value: string) => {
		const found = git(checkout, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${value}^{commit}`], {
			allowFailure: true,
		});
		if (found.status !== 0)
			throw new ReviewInputError(
				`${flag} names no commit in this clone: ${value}; fetch it first, since nothing is fetched`,
			);
		return found.stdout.trim();
	};
	const base = commit("--base", from);
	const head = commit("--head", to);
	const shared = git(checkout, ["merge-base", base, head], { allowFailure: true });
	if (shared.status !== 0) throw new ReviewRefusal(`${head} shares no history with ${base}`);
	const mergeBase = shared.stdout.trim();
	const common = git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const scratch = await lockScratch(common, JSON.stringify(["range", base, head, seat]), { signal, warn });
	try {
		return await isolatedSnapshot(
			checkout,
			head,
			base,
			env,
			async ({ root, parent }, isolated) => {
				const { files, rules } = baseRules(root, base, mergeBase, head);
				const [done] = await runSeats(
					{
						root,
						parent,
						// No branch can take a commit's name, so no PR is ever credited with the session.
						branch: head,
						level: DEFAULT_SIZE,
						alone: true,
						base: { ref: base, sha: base },
						sized: { size: DEFAULT_SIZE, from: "default" },
						change: { base, mergeBase, head, empty: emptyTree(root) },
						files,
						rules,
						given: { instructions: digest(JSON.stringify(files)), rules: digest(DIFF_FLAGS.join(" ")), body: null },
						contributor: null,
						// Nobody looked up who wrote the range.
						trusted: false,
						past: [],
						decided: [],
						quest: null,
						writers: [],
						dir: dirname(scratch.prefix),
						diffs: scratch.prefix,
						env: isolated,
						transport,
						queued: (spent) => queue({ ...spent, branch: head, cwd: checkout }),
						fresh: true,
					},
					[{ reviewer: seat, settles: [] }],
					undefined,
					signal,
					// The caller named the reviewer, so no other stands in for it.
					(_, error) => {
						throw error;
					},
				);
				const { decisions = [], askFirst = null, ...read } = done!.round;
				return {
					base,
					mergeBase,
					head,
					reviewer: read.reviewer,
					model: read.model,
					effort: read.effort,
					session: read.session,
					usage: read.usage,
					score: read.score,
					rationale: read.rationale,
					recommendation: read.recommendation,
					findings: read.findings,
					notes: read.notes,
					decisions,
					askFirst,
				};
			},
			signal,
		);
	} catch (error) {
		throw error instanceof SeatFailure ? error.failure : error;
	} finally {
		scratch.release();
	}
}
