import type { Culprit, Seat } from "@kixel-ai/quest-core/breakage";
import { recordedSize } from "@kixel-ai/quest-core/pr-body";
import { canonicalModel, recorded } from "./models-record";
import type { Pull } from "./sessions";

/** Read the culprit’s seats from its PR body. */
export function culpritOf(pull: Pull): Culprit {
	return {
		number: pull.number,
		merged: pull.state === "merged" && pull.closed !== null ? new Date(pull.closed).toISOString() : null,
		// The field carries older senders' tiers; quest sets none.
		tier: null,
		size: recordedSize(pull.body),
		writers: distinct(recorded(pull.body).implementers.flatMap(({ fields }) => (fields ? [fields] : []))),
		// Kixel Quest has them from the rounds `quest review` posted.
		reviewers: [],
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
