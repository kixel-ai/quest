// Which models the size's ranked list seats for a run.

import type { Size } from "@kixel-ai/quest-core/doc";
import { sameModel } from "../telemetry/models-record";
import { ReviewInputError } from "./errors";
import type { ReviewHarness } from "./harness";
import { type Ladder, type Ladders, type ReviewModel, reviewLadder } from "./models";

/** What picks a round's reviewer from its size's list. */
interface Choice {
	harness?: ReviewHarness;
	model?: string;
	effort?: string;
}

/**
 * The reviewer `--harness`, `--model`, or `--effort` names at `level`, and the index of the ladder entry it stands in
 * for: the ladder's first entry, or `--harness`'s first, with `--model` and `--effort` overriding its model and effort.
 * A `--model` the ladder names runs on its own entry's harness and effort; one it does not runs at that first entry's.
 */
export function pickReviewer(
	reviews: Ladders["reviews"],
	level: Size,
	choice: Choice,
): { picked: ReviewModel; at: number } {
	const list = reviews[level].models;
	const ours = list.filter((e) => choice.harness === undefined || e.harness === choice.harness);
	const named = choice.model === undefined ? undefined : ours.find((e) => sameModel(e.model, choice.model!));
	const entry = named ?? ours[0];
	const harness = choice.harness ?? entry!.harness;
	const model = choice.model ?? entry?.model;
	const effort = choice.effort ?? entry?.effort;
	if (model === undefined || effort === undefined) {
		throw new ReviewInputError(`no ${harness} reviewer at level ${level}; pass --model and --effort`);
	}
	return { picked: { harness, model, effort }, at: entry === undefined ? -1 : list.indexOf(entry) };
}

/** The ladder a run at a level seats from, and the reviewer the options name. */
interface Lineup {
	ladder: Ladder<ReviewModel>;
	/** The reviewer the options name, which must run in the first seat, since a run that names one never measures another. */
	named?: ReviewModel;
}

/**
 * What a run at `level` seats from: `--harness`'s reviewer alone; the ladder with the reviewer `--model` or
 * `--effort` names first, in place of the entry it stands in for; or the ladder as it is. A `guarded` change seats two
 * at every level, which a host's one-model ladder cannot fill, and any other `docsOnly` one seats one. The harnesses
 * in `owed` hold findings only they settle, so they rank within the seats, a backup among them.
 */
export function seating(
	reviews: Ladders["reviews"],
	level: Size,
	choice: Choice,
	guarded: boolean,
	docsOnly: boolean,
	owed: ReadonlySet<ReviewHarness> = new Set(),
	opusXhigh = false,
): Lineup {
	const ladder = reviewLadder(reviews, level, guarded, docsOnly, opusXhigh);
	if (choice.harness !== undefined) {
		const { picked } = pickReviewer(reviews, level, choice);
		return { ladder: { seats: 1, models: [picked] }, named: picked };
	}
	if (ladder.models.length < ladder.seats)
		throw new ReviewInputError(
			`this change needs ${ladder.seats} reviewers, and this host's models.json lists ${ladder.models.length} at level ${level}; add another harness's to its reviews.${level}`,
		);
	const ranked = (models: readonly ReviewModel[], named?: ReviewModel): Ladder<ReviewModel> => {
		const must = models.filter((each) => each === named || owed.has(each.harness));
		const rest = models.filter((each) => !must.includes(each));
		const first = [...must, ...rest.splice(0, Math.max(0, ladder.seats - must.length))];
		return { seats: ladder.seats, models: [...models.filter((each) => first.includes(each)), ...rest] };
	};
	if (choice.model === undefined && choice.effort === undefined) return { ladder: ranked(ladder.models) };
	const { picked, at } = pickReviewer(reviews, level, choice);
	const rest = ladder.models.filter((_, i) => i !== at);
	return { ladder: ranked([picked, ...rest], picked), named: picked };
}
