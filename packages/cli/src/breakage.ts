// What a PR body says about breakage: the culprits its `## Caused by` names, and, for a culprit, how it was made and
// checked, as its own body records it.
import {
	causedBy,
	type Culprit,
	type Finder,
	recordedRisk,
	type Repository,
	type Seat,
	type Severity,
	type Size,
	SIZES,
} from "@kixel-ai/quest-core/core";
import { canonicalModel, recorded } from "./models-record";
import type { PostedReview } from "./posted-reviews";
import { parseReview } from "./review-record";
import type { Pull } from "./usage";

/**
 * One culprit a `## Caused by` section names, and who or what found the breakage, how far it reached, and its incident,
 * when its line says.
 */
export interface Cause {
	number: number;
	found: Finder | null;
	/** The reviewer a `reviewer` finder names, or null. */
	reviewer: string | null;
	/** How far the regression reached, by `RISK.md`'s blast-radius tiers, or null when the line does not say. */
	severity: Severity | null;
	/** The ID of the incident the fix closes, as `quest records incident` reported it. */
	incident: string | null;
}

/** One `## Caused by` line as written, before {@link culprits} folds a culprit's lines together. */
export interface Line extends Cause {
	/** An earlier fix, closed unmerged, that this line's fix redoes, so an escape keeps the earlier opening. */
	replaces: number | null;
}

/** Each culprit in the body's shared Caused by parse that belongs to this repository. */
export function causeLines(body: string, repository: Repository): Line[] {
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	return causedBy(body).flatMap(({ repository, culprit, found, reviewer, severity, incident, replaces }) =>
		repository === name
			? [
					{
						number: culprit,
						found,
						reviewer,
						severity,
						incident,
						replaces: replaces?.repository === name ? replaces.number : null,
					},
				]
			: [],
	);
}

/**
 * The culprits of `repository` that `body`'s `## Caused by` section names, read from its {@link causeLines}. Each culprit
 * and incident keeps its first line, and a culprit whose lines name incidents drops its line naming none.
 */
export function culprits(body: string, repository: Repository): Cause[] {
	const found = new Map<string, Cause>();
	for (const { number, found: by, reviewer, severity, incident } of causeLines(body, repository)) {
		const id = JSON.stringify([number, incident]);
		if (!found.has(id)) found.set(id, { number, found: by, reviewer, severity, incident });
	}
	// A line naming an incident records its culprit's breakage, so the culprit's line naming none would count it twice.
	const named = new Set([...found.values()].filter((c) => c.incident !== null).map((c) => c.number));
	return [...found.values()].filter((c) => c.incident !== null || !named.has(c.number));
}

/**
 * `pull` as a culprit, its tier and reviewers from its `posted` reviews where it has any. Its body is its author's
 * text, so a record this version cannot read leaves the field empty rather than stopping the records of every other PR.
 */
export function culpritOf(pull: Pull, posted?: PostedReview): Culprit {
	const own = recorded(pull.body);
	const risk = posted === undefined ? recordedRisk(pull.body) : posted.risk;
	const tier = risk === null || "malformed" in risk ? null : risk.tier;
	let reviewers: Seat[] = posted?.review ?? [];
	if (posted === undefined)
		try {
			reviewers = parseReview(pull.body);
		} catch {
			// Malformed: no reviewers.
		}
	return {
		number: pull.number,
		merged: pull.state === "merged" && pull.closed !== null ? new Date(pull.closed).toISOString() : null,
		tier,
		size: (own.sizes.find((s) => (SIZES as readonly string[]).includes(s)) as Size | undefined) ?? null,
		writers: distinct(own.implementers.flatMap(({ fields }) => (fields ? [fields] : []))),
		reviewers: distinct(reviewers),
	};
}

/** Each seat once, in first-named order, as several Implementer lines, a shadow, or another spelling may repeat one. */
function distinct(seats: Seat[]): Seat[] {
	const seen = new Map<string, Seat>();
	for (const seat of seats) {
		const { harness, effort } = seat;
		const model = canonicalModel(seat.model);
		const id = JSON.stringify([harness, model, effort]);
		if (!seen.has(id)) seen.set(id, { harness, model, effort });
	}
	return [...seen.values()];
}
