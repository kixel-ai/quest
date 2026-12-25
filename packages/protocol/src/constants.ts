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
/** Task execution tiers in ascending order. */
export const TASK_TIERS = ["pr", "gate", "nightly", "release-gate", "weekly"] as const;
export type TaskTier = (typeof TASK_TIERS)[number];
/** Maximum command name length. */
export const COMMAND_LIMIT = 200;
