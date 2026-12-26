// `quest review --if-needed`: whether an earlier review already covers the head.
import type { Status } from "@kixel-ai/quest-core/forge";
import { settlesReview } from "@kixel-ai/quest-core/pr-body";
import { REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import { git } from "../sys/git";
import { fetchBase, fetchPull, parseBase, sessionBranch } from "./base";
import { pullOn, type ReviewSource } from "./record";
import { trivialEdits } from "./trivial";
import type { PostedOn } from "./types";

/**
 * Why the head of `selected`, or of `root`'s checkout, needs no new round, or null when it does: a review with nothing
 * open, and nothing flagged that a writer's PR body has not {@link settlesReview settled}, counts on it, or a writer's PR gained only {@link trivialEdits} since one and no round `failed` since.
 * A head that is not the PR's pushed one, and a contributor's without a clear security pass, always need a round.
 */
export async function covered(
	root: string,
	{ base, branch }: { base?: string; branch?: string },
	source: ReviewSource,
	read: (pull: PostedOn) => Promise<Status>,
	failed: (pull: PostedOn, reviewed: string) => Promise<boolean>,
	bodyOf: (pull: PostedOn) => Promise<string>,
	signal?: AbortSignal,
): Promise<string | null> {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const { selected } = source;
	// The round refuses a dirty checkout, saying why.
	if (!selected && git(top, ["status", "--porcelain"]) !== "") return null;
	const { ref, sha } = selected ? await fetchPull(top, selected, signal) : await fetchBase(top, base, signal);
	const from = selected?.branch ?? sessionBranch(top, branch, parseBase(top, ref).branch);
	const pull = await pullOn(top, ref, from, source);
	if (pull === null) return null;
	const status = await read(pull);
	const { reviewRecord: record, securityPass, securityPassExempt, author } = status;
	const head = selected?.head ?? git(top, ["rev-parse", "HEAD"]);
	const writer = author?.access === "write";
	if (
		status.head !== head ||
		!record?.localReview ||
		status.checks.failing.some((check) => check.name === REVIEW_CONTEXT) ||
		!(writer || securityPassExempt || securityPass === "clear")
	)
		return null;
	if (status.decisions !== "clear" && !(writer && settlesReview(await bodyOf(pull)))) return null;
	if (record.state === "current" || record.state === "diff-identical")
		return `the review of ${record.head} counts on this head`;
	return record.state === "stale" &&
		writer &&
		trivialEdits(top, record.head, head, sha) &&
		!(await failed(pull, record.head))
		? `only documentation or comments changed since the review of ${record.head}`
		: null;
}
