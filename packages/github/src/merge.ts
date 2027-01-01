// GitHub-specific landing decisions.
// Keep these outside the tracker-independent quest core.
import type { LandingReceipt, Method } from "@kixel-ai/quest-core/forge";
import type { GitHub, GitHubReader, RepositoryReader } from "./client";

/** GitHub merges these states at once and refuses auto-merge because the PR is clean. */
export function immediateMerge(state: string, queue: boolean): boolean {
	return !queue && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(state);
}

/** The one refusal that warrants rereading an initially unknown merge state. */
export function cleanAutoMergeRefusal(message: unknown): boolean {
	return typeof message === "string" && /\bpull request is in clean status\b/i.test(message);
}

/**
 * Whether a PR lacks an approval its base requires, by GitHub's `reviewDecision`. An admin's token may merge or enqueue
 * past the requirement, so only auto-merge, which waits for it, may pick such a head.
 */
export const lacksApproval = (decision: unknown): boolean =>
	decision === "REVIEW_REQUIRED" || decision === "CHANGES_REQUESTED";

/** Merge states in which GitHub may still be running required checks, so only auto-merge can wait for them. */
const PENDING = ["BLOCKED", "UNKNOWN"];

/** The pull request {@link queueHead} queues, as GitHub last reported it. */
interface QueuePick {
	/** The pull request's node ID. */
	id: string;
	/** The head to queue, which must still be the pull request's. */
	head: string;
	mergeState: string;
	/** It lacks an approval its base requires ({@link lacksApproval}). */
	unapproved: boolean;
	/** The auto-merge method GitHub requires, though the queue applies its own. */
	method: Method;
	beforeMutation?: () => void;
}

/**
 * Put `pick.head` in its base's merge queue: enqueue it, or, while GitHub may still be running its required checks
 * (`mergeState` pending) or it lacks a required approval, arm auto-merge bound to it, which enqueues it once they pass.
 * Either joins the back of the queue. GitHub refuses auto-merge for a PR it finished computing as ready, which is then
 * enqueued, unless it lacks the approval, which an admin's enqueue would bypass. Enqueueing directly matters: GitHub
 * often leaves an armed PR that is already ready out of the queue
 * (https://github.com/orgs/community/discussions/209348). A refusal throws GitHub's error.
 */
export async function queueHead(
	github: GitHub,
	pick: QueuePick,
	reader: GitHubReader = github,
	repositoryReader: RepositoryReader = async () => reader,
): Promise<LandingReceipt> {
	const { id, head, mergeState, method, beforeMutation } = pick;
	const enqueue = () => github.land({ action: "enqueue", id, head, beforeMutation }, reader, repositoryReader);
	if (!pick.unapproved && !PENDING.includes(mergeState)) return enqueue();
	try {
		return await github.land({ action: "arm", id, head, method, beforeMutation }, reader, repositoryReader);
	} catch (error) {
		// An UNKNOWN state GitHub finished computing as ready: nothing is left to wait for.
		if (pick.unapproved || !cleanAutoMergeRefusal(error instanceof Error ? error.message : null)) throw error;
		return enqueue();
	}
}
