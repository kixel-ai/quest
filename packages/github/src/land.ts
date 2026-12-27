export { QUEUE_CHECK } from "@kixel-ai/quest-core/pr-policy";
export { LAND_CHECK, manualPicked, pin, pinned } from "./land-markers";

/** Why the gate or the queue removed a PR; `quest pr status` prints it under `landing-stopped`. */
export type Reason =
	| "merge_conflict"
	| "failed_checks"
	| "changes_requested"
	| "unresolved_conversations"
	// A writer's push after the pick, which live gates judge again.
	| "head_moved"
	// GitHub refused to move the branch back off the queue's unlanded commit, so someone must restore it.
	| "restore_refused"
	| "not_pinned"
	| "tree_mismatch"
	| "merge_refused"
	| "fork_head"
	| "unanswered_signal"
	// An unsettled `AFK (unsure)` decision in its `## Decisions`, which /quest-back settles.
	| "afk_unsure"
	| "unreviewed"
	| "security_pass"
	| "agent_rules"
	| "caused_by";

/** The hidden line an ejection comment carries, which `quest pr status` reads. */
export const EJECTED = /^<!-- quest land: ([a-z_]+) -->$/m;
