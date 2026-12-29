import { causedByRefused } from "./pr-body";

// What a PR body's `## Caused by` lines, as `causedBy` reads them, mean for landing and for breakage records.

/**
 * Why the queue refuses a culprit line without a valid finder, reviewer name, or severity, or null when all lines pass.
 * Locate each line by number so the comment needn't repeat the PR body.
 */
export const refused = causedByRefused;
