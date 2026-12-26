// What `quest review --json` prints.

import { ASK_FIRST_GATES, SIZES } from "@kixel-ai/quest-protocol/constants";
import { s } from "@kixel-ai/quest-protocol/schema";
import { skip } from "./errors";
import { reviewersOutput } from "./host";
import { recordOutcome } from "./record";
import { flagged, round, tally, unneeded } from "./types";

/** What a run of `quest review --json` prints. */
export const runOutput = s.object({
	/** One per reviewer. */
	rounds: s.array(round),
	/** Every reviewer's findings across the branch's rounds. */
	tallies: s.array(tally),
	level: s.enum(SIZES),
	skipped: s.array(skip),
	/** The second reviewer the round skipped. */
	unneeded: s.nullable(unneeded),
	/** The branch's flagged decisions. */
	decisions: s.array(flagged),
	/** The `Ask first` gates the branch trips; null when a reviewer judged none. */
	askFirst: s.nullable(s.array(s.enum(ASK_FIRST_GATES))),
	/** The acceptance reason under `--accept`. */
	accepted: s.nullable(s.string()),
	/** Whether the review stopped converging, so the maintainer picks what comes next. */
	stalled: s.boolean,
	stallReason: s.nullable(s.string()),
	record: s.nullable(recordOutcome),
	next: s.string(),
});

/** What `--if-needed` prints when no round runs: why the head is covered, and the next step. */
export const coveredOutput = s.object({ covered: s.string(), next: s.string() });

/** A review, its existing coverage, or the readiness of each reviewer. */
export const reviewOutput = s.union(runOutput, coveredOutput, reviewersOutput);
