/** Supported quest sizes. */
export const SIZES = ["XS", "S", "M", "L", "XL"] as const;
export type Size = (typeof SIZES)[number];
export const TIERS = ["low", "medium", "high"] as const;
export type Tier = (typeof TIERS)[number];
export const storedSize = (value: unknown): unknown => (value === "XXS" ? "XS" : value === "XXL" ? "XL" : value);
/** Task execution tiers in ascending order. */
export const TASK_TIERS = ["pr", "gate", "nightly", "release-gate", "weekly"] as const;
export type TaskTier = (typeof TASK_TIERS)[number];
/** Maximum command name length. */
export const COMMAND_LIMIT = 200;
