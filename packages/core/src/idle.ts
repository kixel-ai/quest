// What an open PR waits on, as one word: who or what moves it next, so a coordinator can pick those it can advance.
import { type Wait, onMaintainer } from "./waiting";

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

/** What decides an open PR's {@link IdleReason}. */
export interface IdleFacts {
	/** A session holds it: a hold label, or a draft its starter has not handed back. */
	held: boolean;
	/** The session behind that hold is proven ended, and was the reader's own. */
	abandoned: boolean;
	/** It is in a merge queue. */
	queued: boolean;
	/** Auto-merge is on, which queues it unless it is `stuck`. */
	autoMerge: boolean;
	/** It conflicts with its base or a check its base requires failed, which auto-merge stays on through. */
	stuck: boolean;
	/** What its body hands back, from `handBackWaits`. */
	waits: Wait[];
	/** A review checkpoint locks it until the user picks. */
	locked: boolean;
	/** A check its base requires is still running. */
	checking: boolean;
}

// Every outage a session records names the command or quotes its error, so a wait on some other quota never matches.
const REVIEW = /\bquest[ -]review\b|\breviewers could run\b/i;
const OUTAGE =
	/\boutage\b|\bexit(?:s|ed)?(?: code)? 3\b|\b(?:usage|rate) limit|\bquota\b|\bout of credits\b|\blogged out\b|\breviewers? could run\b/i;

/** Whether `wait` records that `quest review` could not seat its reviewers, whoever it names; a decision never does. */
export function reviewerOutage(wait: Wait): boolean {
	return wait.kind !== "decision" && REVIEW.test(wait.text) && OUTAGE.test(wait.text);
}

/** The first of {@link IDLE_REASONS} that applies. A wait recording a reviewer outage counts only as `outage`. */
export function idleReason({
	held,
	abandoned,
	queued,
	autoMerge,
	stuck,
	waits,
	locked,
	checking,
}: IdleFacts): IdleReason {
	if (held) return abandoned ? "abandoned" : "held";
	if (queued || (autoMerge && !stuck)) return "queued";
	const others = waits.filter((wait) => !reviewerOutage(wait));
	if (others.some(onMaintainer)) return "maintainer";
	if (others.length > 0) return "outside";
	if (locked) return "locked";
	if (waits.length > 0) return "outage";
	return checking ? "checks" : "actionable";
}
