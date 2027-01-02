// `quest review --if-needed`: whether an earlier review already covers the head.
import type { Status } from "@kixel-ai/quest-core/forge";
import { orchestratorDecisions } from "@kixel-ai/quest-core/manifest-decisions";
import { commitReader } from "@kixel-ai/quest-core/manifest-parse";
import { settlesReview } from "@kixel-ai/quest-core/pr-body-policy";
import { needsFreshReview, orchestratorSettlesReview, reviewCounts } from "@kixel-ai/quest-core/pr-policy";
import { REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import type { GitContext } from "../pr/github";
import { git } from "../sys/git";
import { fetchBase, fetchPull, parseBase, sessionBranch } from "./base";
import { pullOn, type ReviewSource } from "./record";
import { recordReadablePull } from "./state";
import type { PostedOn } from "./types";

/**
 * Why the head of `selected`, or of `root`'s checkout, needs no new round, or null when it does: a review with nothing
 * open and nothing flagged that a writer's PR body has not {@link settlesReview settled} counts on it.
 * Only writer statuses can attest Ask first. A contributor's status binds the security pass to the body instead.
 * A head that is not the PR's pushed one, and a contributor's without a clear security pass, always need a round.
 */
export async function covered(
	context: GitContext,
	{ base, branch }: { base?: string; branch?: string },
	source: ReviewSource,
	read: (pull: PostedOn) => Promise<Status>,
	bodyOf: (pull: PostedOn) => Promise<string>,
	signal?: AbortSignal,
): Promise<string | null> {
	const { selected } = source;
	const top = context.root;
	// The round refuses a dirty checkout, saying why.
	if (!selected && git(top, ["status", "--porcelain"]) !== "") return null;
	const { ref, sha } = selected ? await fetchPull(context, selected, signal) : await fetchBase(context, base, signal);
	const from = selected?.branch ?? sessionBranch(top, branch, parseBase(context, ref).branch);
	const pull = await pullOn(context, ref, from, source);
	if (pull === null) return null;
	if (!selected)
		await recordReadablePull(git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), pull, signal);
	const status = await read(pull);
	const { reviewRecord: record, securityPass, securityPassExempt, author } = status;
	const head = selected?.head ?? git(top, ["rev-parse", "HEAD"]);
	const writer = author?.access === "write";
	if (
		status.head !== head ||
		needsFreshReview(status) ||
		!reviewCounts(status) ||
		!record ||
		(writer && record.askFirst == null) ||
		status.checks.failing.some((check) => check.name === REVIEW_CONTEXT) ||
		!(writer || securityPassExempt || securityPass === "clear")
	)
		return null;
	const orchestrator = orchestratorDecisions(commitReader((args) => git(top, args), sha));
	const reviewOrch = orchestratorSettlesReview(orchestrator, record.askFirst);
	if (status.decisions !== "clear" && !(writer && settlesReview(await bodyOf(pull), { orchestrator: reviewOrch })))
		return null;
	return `the review of ${record.head} counts on this head`;
}
