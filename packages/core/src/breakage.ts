// A breakage: what a merged PR broke, as `quest` sends it to Kixel Code beside the session records. It comes from a
// later PR naming the culprit under `## Caused by`, or from an incident a deploy or alert reports. Reverts and red
// default-branch runs are left to the store, which reads them from the forge itself.

import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { SIZES } from "./doc";
import { SEVERITIES, TIERS } from "./reviews";

/** Who or what found a breakage, cheapest first: a person or customer finding it costs more than a check. */
export const FINDERS = ["check", "reviewer", "queue", "canary", "person", "customer"] as const;
export type Finder = (typeof FINDERS)[number];

const seat = s.object({ harness: s.text, model: s.text, effort: s.text });

/** One writer or reviewer seat as the culprit's PR body records it. */
export type Seat = Infer<typeof seat>;

const culprit = s.object({
	number: s.ordinal,
	/** When it merged, ISO 8601 UTC; null when it never did, as a closed PR whose commits landed elsewhere. */
	merged: s.nullable(s.instant),
	/** Its risk tier, which only an older `quest` read from its `## Review` record; null otherwise. */
	tier: s.nullable(s.enum(TIERS)),
	/** Its size, from its `## Models` record. */
	size: s.nullable(s.enum(SIZES)),
	/** The writers its `Implementer:` lines name. */
	writers: s.array(seat),
	/** The local reviewers its `## Review` record names, the guardrail it passed. */
	reviewers: s.array(seat),
});

/** The PR that caused a breakage, with what its body records of how it was made and checked. */
export type Culprit = Infer<typeof culprit>;

const oneLine = s.refine(s.text, (value, at) => {
	if (/[\r\n]/.test(value)) at.fail("spans lines");
});

const fields = s.object({
	/** The culprit's repository as lowercase `owner/repo`. */
	repository: s.repository,
	/** Null only for an incident whose culprit is not known yet. */
	culprit: s.nullable(culprit),
	/** The PR naming the culprit under `## Caused by`, or null for an incident a fix has not closed. */
	fix: s.nullable(s.ordinal),
	/** The ID its reporter gave an incident, such as the alert's URL, or null for a fix naming no incident. */
	incident: s.nullable(oneLine),
	/** Null when the fix's `## Caused by` line does not say. */
	found: s.nullable(s.enum(FINDERS)),
	/** When it was found, ISO 8601 UTC: the incident's report, else the fix PR's opening. */
	at: s.instant,
	// Each absent from a sender older than the field, and kept absent, so a record reads back as sent.
	/** The reviewer a `reviewer` finder names, if the line names one. */
	reviewer: s.optional(s.nullable(oneLine)),
	/** How far the regression reached, as the line says; null or absent when it does not. */
	severity: s.optional(s.nullable(s.enum(SEVERITIES))),
	/** The earlier fix in the fix's repository, closed unmerged, that this one redoes; null or absent for none. */
	replaces: s.optional(s.nullable(s.ordinal)),
});

/**
 * One breakage. One naming an incident is keyed by its repository and that ID, else by its repository, culprit, and
 * fix, so a resend replaces it. An open incident closes when it is reported again with its culprit, or when a merged
 * fix's `## Caused by` names it: the fix's record, holding culprit, fix, and incident, then replaces it. A store
 * replacing an incident keeps its earlier `at`, and its finder when the fix names none, since the fix opened later.
 */
export type BreakageRecord = Infer<typeof fields>;

/** The schema of a breakage, which names a fix, an incident, or both. */
export const breakage = s.refine(fields, ({ fix, incident, culprit, reviewer, found }, at) => {
	if (fix === null && incident === null) at.fail("names neither a fix nor an incident");
	if (fix !== null && culprit === null) at.fail("has a fix that names no culprit");
	if (fix !== null && fix === culprit?.number) at.fail("has a PR that fixes itself");
	if ((reviewer ?? null) !== null && found !== "reviewer") at.fail("is set without found reviewer", "reviewer");
});

/** `value` as a breakage, failing on any missing, extra, or ill-typed field, or one naming neither fix nor incident. */
export const parseBreakage = (value: unknown): BreakageRecord => parse(breakage, value, "breakage record");

/** The identity a store replaces a breakage by. */
export const breakageKey = (b: BreakageRecord): string =>
	JSON.stringify(b.incident === null ? [b.repository, b.culprit?.number, b.fix] : [b.repository, b.incident]);
