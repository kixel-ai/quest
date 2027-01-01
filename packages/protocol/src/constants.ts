/** Supported quest sizes. */
export const SIZES = ["XS", "S", "M", "L", "XL"] as const;
export type Size = (typeof SIZES)[number];
export const TIERS = ["low", "medium", "high"] as const;
export type Tier = (typeof TIERS)[number];
export const storedSize = (value: unknown): unknown => (value === "XXS" ? "XS" : value === "XXL" ? "XL" : value);
/** A writer A/B arm: A runs the size's own first writer, B the alternative. */
export const ARMS = ["A", "B"] as const;
export type Arm = (typeof ARMS)[number];
/** The assignment a session records for an experiment it was kept out of on purpose, which no arm may be named. */
export const EXCLUDED = "excluded";
/** A reviewing seat's role: the rung's pick, the shadow one effort away that gates nothing, or a multi-seat rung's second or third. */
export const SEATS = ["pick", "shadow", "second", "third"] as const;
export type SeatRole = (typeof SEATS)[number];
/** How severe a local reviewer judged a finding. */
export const SEVERITIES = ["high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** How a posted finding settled, including when a later round or a new session replaced it. */
export const SETTLED = ["fixed", "refuted", "deferred", "superseded"] as const;
export type Settled = (typeof SETTLED)[number];
/**
 * The `Ask first` gates only a reader can judge, as the question each asks. A `quest review` status attests which of
 * them its head trips, so a landing no person or coordinator picks never bypasses one.
 */
export const ASK_FIRST = {
	plan_override:
		"Does it contradict or drop part of an existing quest's settled Goal or Plan, or a recorded maintainer decision, " +
		"without a recorded decision covering that? Decisions are recorded in the base's quests and `docs/decisions/` or in a " +
		"verified write-access comment, never only in the PR's own text or diff. Having no quest, adding new quest plans, " +
		"settling what a Plan leaves open, or deleting the quest it finishes is not an override by itself.",
	pivot: "Does it make a major architecture, public API, or wire format pivot?",
	trust_boundary: "Does it widen a trust boundary, such as CODEOWNERS, a merge gate, or a workflow's permissions?",
	irreversible: "Does landing it cut a release or destroy production data or schema?",
} as const;
export type AskFirst = keyof typeof ASK_FIRST;
/** {@link ASK_FIRST}'s gates, in the order a status names them. */
export const ASK_FIRST_GATES = Object.keys(ASK_FIRST) as AskFirst[];
/** The CPU architectures a task targets. `armv7` is AArch32, which only some 64-bit Arm Linux hosts execute. */
export const TASK_ARCHES = ["aarch64", "x86_64", "armv7"] as const;
export type TaskArch = (typeof TASK_ARCHES)[number];

/** Every operating system and architecture pair a task may target. */
export const TASK_PLATFORMS = [
	"linux/aarch64",
	"linux/x86_64",
	"linux/armv7",
	"macos/aarch64",
	"windows/x86_64",
	"windows/aarch64",
] as const;
export type Platform = (typeof TASK_PLATFORMS)[number];

/** Task execution tiers in ascending order. */
export const TASK_TIERS = ["pr", "gate", "nightly", "release-gate", "weekly"] as const;
export type TaskTier = (typeof TASK_TIERS)[number];
/** Maximum command name length. */
export const COMMAND_LIMIT = 200;
/** Who or what found a breakage, cheapest first: a person or customer finding it costs more than a check. */
export const FINDERS = ["check", "reviewer", "queue", "canary", "person", "customer"] as const;
export type Finder = (typeof FINDERS)[number];
/** The operating systems a `## Hosts` item may name. */
export const HOST = ["linux", "macos", "windows"] as const;
export type Host = (typeof HOST)[number];
/** Why `quest` passed over a ranked entry: its CLI is not installed, it is logged out, or it is at its usage limit. */
export const PASSED_REASONS = ["missing", "logged-out", "limited"] as const;
export type PassedReason = (typeof PASSED_REASONS)[number];
