// What a PR body says about breakage: the culprits its `## Caused by` names, and, for a culprit, how it was made and
// checked, as its own body records it.
import {
	type Culprit,
	type Finder,
	FINDERS,
	recordedRisk,
	type Repository,
	type Seat,
	type Size,
	SIZES,
} from "@kixel-ai/quest-core/core";
import { canonicalModel, recorded } from "./models-record";
import { parseReview } from "./review-record";
import type { Pull } from "./usage";

/** One culprit a `## Caused by` section names, and who or what found the breakage and its incident, when its line says. */
export interface Cause {
	number: number;
	found: Finder | null;
	/** The reviewer a `reviewer` finder names, as `found by reviewer Pullfrog`; null for a bare one or another finder. */
	reviewer: string | null;
	/** The ID of the incident the fix closes, as `quest records incident` reported it. */
	incident: string | null;
}

/** One `## Caused by` line as written, before {@link culprits} folds a culprit's lines together. */
export interface Line extends Cause {
	/** An earlier fix, closed unmerged, that this line's fix redoes, so an escape keeps the earlier opening. */
	replaces: number | null;
}

/**
 * Each line of `body`'s `## Caused by` section naming a culprit of `repository`: each bullet that opens with
 * `[owner/repo#N](url) - why`. A link anywhere else on a line, as context or a "fixed by" aside, names no culprit.
 * A line may end with a parenthesis of any of three parts, in order, as
 * `(found by reviewer Pullfrog; replaces <PR URL>; incident <id>)`: who found it, an article allowed and a reviewer
 * named after `reviewer`, the closed fix of `repository` it redoes, as its URL or a Markdown link to it, and the
 * incident the fix closes.
 */
export function causeLines(body: string, repository: Repository): Line[] {
	const heading = /^## Caused by[ \t]*\r?$/m.exec(body);
	if (!heading) return [];
	const rest = body.slice(heading.index + heading[0].length);
	const section = rest.slice(0, /^## /m.exec(rest)?.index ?? rest.length);
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const name = `${escape(repository.owner)}/${escape(repository.repo)}`;
	const culprit = new RegExp(
		`^- \\[${name}#(\\d+)\\]\\(https://github\\.com/${name}/pull/(\\d+)\\) - \\S[^\\r\\n]*`,
		"gim",
	);
	const tail = new RegExp(
		`\\((?:found by (?:an? |the )?(${FINDERS.join("|")})(?: ([^;()\\r\\n]+?))?(?:; |(?=\\))))?(?:replaces ([^;\\r\\n]+?)(?:; |(?=\\))))?(?:incident ([^\\r\\n]+?))?\\)\\s*$`,
		"i",
	);
	// An unreadable replacement names none, keeping the line's other parts.
	const replacement = new RegExp(`^(?:\\[${name}#\\d+\\]\\()?https://github\\.com/${name}/pull/(\\d+)\\)?$`, "i");
	return [...section.matchAll(culprit)]
		.filter((match) => match[1] === match[2])
		.map((match) => {
			let parts = tail.exec(match[0]) ?? [];
			// Only a reviewer is named; another finder with words after it is no parenthesis this reads.
			if (parts[2] !== undefined && parts[1]?.toLowerCase() !== "reviewer") parts = [];
			const [, by, name, replaced, named] = parts;
			const replaces = replacement.exec(replaced?.trim() ?? "")?.[1];
			return {
				number: Number(match[1]),
				found: (by?.toLowerCase() as Finder | undefined) ?? null,
				reviewer: name?.trim() || null,
				incident: named?.trim() || null,
				replaces: replaces === undefined ? null : Number(replaces),
			};
		});
}

/**
 * The culprits of `repository` that `body`'s `## Caused by` section names, read from its {@link causeLines}. Each culprit
 * and incident keeps its first line, and a culprit whose lines name incidents drops its line naming none.
 */
export function culprits(body: string, repository: Repository): Cause[] {
	const found = new Map<string, Cause>();
	for (const { number, found: by, reviewer, incident } of causeLines(body, repository)) {
		const id = JSON.stringify([number, incident]);
		if (!found.has(id)) found.set(id, { number, found: by, reviewer, incident });
	}
	// A line naming an incident records its culprit's breakage, so the culprit's line naming none would count it twice.
	const named = new Set([...found.values()].filter((c) => c.incident !== null).map((c) => c.number));
	return [...found.values()].filter((c) => c.incident !== null || !named.has(c.number));
}

/**
 * `pull` as a culprit. Its body is its author's text, so a record this version cannot read leaves the field empty
 * rather than stopping the records of every other PR.
 */
export function culpritOf(pull: Pull): Culprit {
	const own = recorded(pull.body);
	const risk = recordedRisk(pull.body);
	const tier = risk === null || "malformed" in risk ? null : risk.tier;
	let reviewers: Seat[] = [];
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
