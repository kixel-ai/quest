// What `quest next` prints: its actions, their reasons, and the gates it leaves to the coordinator.

import { hostsNamed, QUEST_ROLES, SIZES } from "@kixel-ai/quest-core/doc";
import { ARMS } from "@kixel-ai/quest-core/record";
import { ASK_FIRST } from "@kixel-ai/quest-core/reviews";
import { checkedWait, gate } from "@kixel-ai/quest-core/unblocked";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { model } from "../../review/models";
import { fleet } from "../fleet";

/** What a coordinator can do, in the order `quest next` lists them. */
export const ACTIONS = [
	"rotate",
	"merge_candidate",
	"dispatch_iterate",
	"dispatch_review",
	"ask_human",
	"dispatch_start",
	"wait",
] as const;
export type ActionKind = (typeof ACTIONS)[number];

/** Each gate `quest next` cannot decide, as the question the coordinator settles before acting. */
export const JUDGE = {
	...ASK_FIRST,
	untracked_feature:
		"No base quest covers it: is it more than a clear bug, test, or docs fix, with no maintainer pick?",
	plan_choices: "Was every kept quest and choice in it picked, as Merge picks requires?",
	flagged_decisions: "Does a Maintainer: entry in ## Decisions settle each item in ## Review?",
	trivial_edits:
		"Is every commit since the reviewed head trivial, as /quest-merge defines it? If not, run /quest-review.",
	queue_only_checks: "Do the workflow triggers show that each unreported required check runs only on queue candidates?",
	landing_stopped: "Did a push or rerun since the queue dropped it fix why? If not, run /quest-iterate.",
	manual_dequeue: "Did the maintainer take it out of the queue? If so, it needs their new pick.",
	wait_cleared: "Has the whole condition cleared? Evidence shows only that a reference went stale.",
	stale_hold: "Is the hold stale (ask before taking it over), or your own delegate's finished draft?",
	implemented_elsewhere: "Does an open PR that changes this quest's file already implement it?",
} as const;
export type JudgeGate = keyof typeof JUDGE;

/** Why an item got its action. */
const REASON_CODES = [
	"abandoned_hold",
	"afk_unsure",
	"auto_merge_off",
	"awaiting_pick",
	"caused_by",
	"changes_requested",
	"checks_pending",
	"checks_unreported",
	"claim_without_pr",
	"cleared_wait",
	"compacted",
	"conflict",
	"contributor_pick",
	"decisions_pending",
	"failed_checks",
	"gates_passed",
	"head_moved",
	"held",
	"landing_stopped",
	"loop_budget",
	"maintainer_wait",
	"manual_dequeue",
	"mergeability_unknown",
	"missing_review",
	"no_write_access",
	"open_findings",
	"outside_wait",
	"parking",
	"queued",
	"ready_quest",
	"release",
	"review_lock",
	"review_stall",
	"review_unverified",
	"reviewer_outage",
	"runaway",
	"security_pass",
	"security_pass_failed",
	"signal",
	"stale_blocked_draft",
	"stale_review",
	"unresolved_threads",
	"unsettled_choices",
	"writer_steps",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

const reasonGiven = s.object({
	code: s.enum(REASON_CODES),
	/** What was seen, such as the failed checks' names. */
	detail: s.nullable(s.string()),
});

export type Reason = Infer<typeof reasonGiven>;

const common = {
	/** The PR's URL, or null for a quest without one or a `rotate`. */
	pr: s.nullable(s.string()),
	/** The base quest it is or carries. */
	quest: s.nullable(s.string()),
	/** The PR head this was decided on, which `quest merge --land` takes. */
	head: s.nullable(s.string()),
	idleSince: s.nullable(s.string()),
	/** Why, most pressing first; never empty. */
	reasons: s.array(reasonGiven),
	/** The gates left to the coordinator; settle each before acting. */
	judge: s.array(s.object({ gate: s.enum(Object.keys(JUDGE) as JudgeGate[]), question: s.string() })),
	/** The `## Waiting` items behind it, with any evidence that a reference went stale. */
	waits: s.array(checkedWait),
	/** The `## Hosts` of the base quest and the epics above it, or null without one. */
	hosts: s.nullable(hostsNamed),
	/** With `--hosts`, where a `dispatch_*` action may run, best first. */
	fleet: s.optional(fleet),
};

const routedModel = s.object({ ...model.shape, routeCommand: s.string() });

/** One entry that can run a start or iterate, with the command its session records the routing with. */
export type RoutedModel = Infer<typeof routedModel>;

/** What runs a start or iterate, the first entry in the writer A/B `arm` when there is one. */
const routed = {
	size: s.enum(SIZES),
	arm: s.nullable(s.enum(ARMS)),
	cohort: s.nullable(s.string()),
	models: s.array(routedModel),
};

/** What `quest next --json` prints of each action. */
export const nextAction = s.union(
	s.object({
		action: s.enum(["rotate", "merge_candidate", "dispatch_review", "wait"]),
		...common,
	}),
	// Its size is the work left on the PR, not its quest's.
	s.object({ action: s.literal("dispatch_iterate"), ...common, ...routed }),
	s.object({
		action: s.literal("ask_human"),
		...common,
		/**
		 * With `--afk`, whether `/quest-afk` may `decide` it by taking the recommended option, or must `hold` it for
		 * `/quest-back`; null otherwise.
		 */
		afk: s.nullable(s.enum(["decide", "hold"])),
		/** The blocked quests a base quest's waits stall; null for a PR. */
		gates: s.nullable(gate),
	}),
	s.object({
		action: s.literal("dispatch_start"),
		...common,
		/** Every wait on it is an outside one, so it starts with `quest start --cleared` once verified. */
		cleared: s.boolean,
		/** The open PRs that change the quest's file. */
		overlaps: s.array(s.string()),
		/** Why the host running `quest next` cannot start it, by its `## Hosts`; another host still may. */
		localHostMismatch: s.nullable(s.string()),
		dependents: s.number(),
		role: s.enum(QUEST_ROLES),
		...routed,
	}),
);

/** One thing to do next. */
export type NextAction = Infer<typeof nextAction>;

export const reason = (code: ReasonCode, detail: string | null = null): Reason => ({ code, detail });
