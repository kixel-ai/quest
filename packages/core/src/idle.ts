// What an open PR waits on, as one word: who or what moves it next, so a coordinator can pick those it can advance.
import type { Wait } from "./waiting";

/** Why an open PR is idle, in the order they apply: a PR gives the first that fits it. */
export const IDLE_REASONS = [
	"abandoned",
	"held",
	"queued",
	"maintainer",
	"outside",
	"locked",
	"outage",
	"checks",
	"actionable",
] as const;
export type IdleReason = (typeof IDLE_REASONS)[number];

// Every outage a session records names the command or quotes its error, so a wait on some other quota never matches.
const REVIEW = /\bquest[ -]review\b|\breviewers could run\b/i;
const OUTAGE =
	/\boutage\b|\bexit(?:s|ed)?(?: code)? 3\b|\b(?:usage|rate) limit|\bquota\b|\bout of credits\b|\blogged out\b|\breviewers? could run\b/i;

/** Whether `wait` records that `quest review` could not seat its reviewers, whoever it names; a decision never does. */
export function reviewerOutage(wait: Wait): boolean {
	return wait.kind !== "decision" && REVIEW.test(wait.text) && OUTAGE.test(wait.text);
}
