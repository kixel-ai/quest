import { type Culprit, type Seat, type Size, SIZES } from "@kixel-ai/quest-core/core";
import { canonicalModel, recorded } from "./models-record";
import { parseReview } from "./review-record";
import type { Pull } from "./sessions";

/** Read the culprit’s seats from its PR body, tolerating malformed review records. */
export function culpritOf(pull: Pull): Culprit {
	const own = recorded(pull.body);
	let reviewers: Seat[] = [];
	try {
		reviewers = parseReview(pull.body);
	} catch {
		// Malformed: no reviewers.
	}
	return {
		number: pull.number,
		merged: pull.state === "merged" && pull.closed !== null ? new Date(pull.closed).toISOString() : null,
		// The field carries older senders' tiers; quest sets none.
		tier: null,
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
