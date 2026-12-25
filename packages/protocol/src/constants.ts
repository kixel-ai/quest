/** Supported quest sizes. */
export const SIZES = ["XS", "S", "M", "L", "XL"] as const;
export type Size = (typeof SIZES)[number];
export const TIERS = ["low", "medium", "high"] as const;
export type Tier = (typeof TIERS)[number];
export const storedSize = (value: unknown): unknown => (value === "XXS" ? "XS" : value === "XXL" ? "XL" : value);
/** A writer A/B arm: A runs the size's own first writer, B the alternative. */
export const ARMS = ["A", "B"] as const;
export type Arm = (typeof ARMS)[number];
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
	plan_override: "Does it override a settled plan or Goal that no recorded decision covers?",
	pivot: "Does it make a major architecture, public API, or wire format pivot?",
	trust_boundary: "Does it widen a trust boundary, such as CODEOWNERS, a merge gate, or a workflow's permissions?",
	irreversible: "Does landing it cut a release or destroy production data or schema?",
} as const;
export type AskFirst = keyof typeof ASK_FIRST;
/** {@link ASK_FIRST}'s gates, in the order a status names them. */
export const ASK_FIRST_GATES = Object.keys(ASK_FIRST) as AskFirst[];
/** Task execution tiers in ascending order. */
export const TASK_TIERS = ["pr", "gate", "nightly", "release-gate", "weekly"] as const;
export type TaskTier = (typeof TASK_TIERS)[number];
/** Maximum command name length. */
export const COMMAND_LIMIT = 200;
