// What `quest next` prints: its actions, their reasons, and the gates it leaves to the coordinator.

import { hostsNamed, QUEST_ROLES, SIZES } from "@kixel-ai/quest-core/doc";
import { status as shownStatus } from "@kixel-ai/quest-core/forge";
import { TRIAGE_BLOCKERS } from "@kixel-ai/quest-core/pr-policy";
import { ARMS } from "@kixel-ai/quest-core/record";
import { checkedWait, gate } from "@kixel-ai/quest-core/unblocked";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { model } from "../../review/models";
import { assignment, fleet, twoSeats } from "../fleet";

/** What a coordinator can do, in the order `quest next` lists them. */
export const ACTIONS = [
	"merge_candidate",
	"dispatch_iterate",
	"dispatch_review",
	"decide",
	"ask_human",
	"dispatch_start",
	"wait",
] as const;

/** Each gate `quest next` cannot decide, as the question the coordinator settles before acting. */
export const JUDGE = {
	untracked_feature:
		"No base quest covers it: is it more than a clear bug, test, or docs fix, with no maintainer pick?",
	plan_choices: "Was every kept quest and choice in it picked, as Merge picks requires?",
	queue_only_checks: "Do the workflow triggers show that each unreported required check runs only on queue candidates?",
	wait_cleared: "Has the whole condition cleared? Evidence shows only that a reference went stale.",
	implemented_elsewhere: "Does an open PR that changes this quest's file already implement it?",
} as const;
export type JudgeGate = keyof typeof JUDGE;

/** Why an item got its action: what blocks a PR, or what the loop itself found. */
const REASON_CODES = [...TRIAGE_BLOCKERS, "claim_without_pr", "gates_passed", "ready_quest"] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

const reasonGiven = s.object({
	code: s.enum(REASON_CODES),
	/** What was seen, such as the failed checks' names. */
	detail: s.nullable(s.string()),
});

export type Reason = Infer<typeof reasonGiven>;

const common = {
	/** The PR's URL, or null for a quest without one. */
	pr: s.nullable(s.string()),
	/** The base quest it is or carries. */
	quest: s.nullable(s.string()),
	/** The PR head this was decided on, which `quest pr land` takes. */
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
	/** What `quest pr status` reads of the PR, for one named to `quest next`. */
	status: s.optional(shownStatus),
};

const routedModel = s.object({ ...model.shape, routeCommand: s.string() });

/** One entry that can run a dispatch, with the command its session records the routing with. */
export type RoutedModel = Infer<typeof routedModel>;

/** A start leads with its writer A/B entry, an iterate keeps the arm for attribution, and a review has none. */
const routed = {
	size: s.enum(SIZES),
	arm: s.nullable(s.enum(ARMS)),
	cohort: s.nullable(s.string()),
	models: s.array(routedModel),
	/** Why two reviewers read the PR whatever its size. Absent when the size and the host's ladder decide. */
	twoSeats: s.optional(twoSeats),
};

const dispatches = [
	s.object({
		action: s.literal("dispatch_review"),
		...common,
		/**
		 * Whether only all of `/quest-review` settles it, by editing the PR or answering recorded findings. `quest review`
		 * alone would leave the same review to dispatch again.
		 */
		needsEdits: s.boolean,
		...routed,
	}),
	// Its size is the work left on the PR, while reviewSize is the whole PR's review level.
	s.object({
		action: s.literal("dispatch_iterate"),
		...common,
		role: s.enum(QUEST_ROLES),
		writer: s.optional(assignment),
		...routed,
		/** The level `quest review` runs at for the whole PR, used to check host reviewer readiness. */
		reviewSize: s.enum(SIZES),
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
] as const;

export const dispatchAction = s.union(...dispatches);

/** What `quest next --json` prints of each action. */
export const nextAction = s.union(
	s.object({ action: s.literal("merge_candidate"), ...common }),
	s.object({
		action: s.literal("wait"),
		...common,
		/** The active hold that made this a held wait, including the starter draft hold. */
		hold: s.optional(
			s.object({
				label: s.nullable(s.string()),
				owner: s.nullable(s.string()),
				session: s.nullable(s.string()),
				takenAt: s.nullable(s.string()),
				starterHold: s.boolean,
			}),
		),
	}),
	s.object({
		action: s.literal("decide"),
		...common,
		/** The blocked quests a base quest's waits stall; null for a PR. */
		gates: s.nullable(gate),
	}),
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
	...dispatches,
);

/** One thing to do next. */
export type NextAction = Infer<typeof nextAction>;

export const reason = (code: ReasonCode, detail: string | null = null): Reason => ({ code, detail });
