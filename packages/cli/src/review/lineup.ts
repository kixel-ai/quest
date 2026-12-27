// Which models the size's ranked list seats for a run.

import type { Size } from "@kixel-ai/quest-core/doc";
import { sameModel } from "../telemetry/models-record";
import { ReviewInputError } from "./errors";
import type { ReviewHarness } from "./harness";
import { type Ladder, ladders, type ReviewModel, reviewLadder } from "./models";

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
export function pickReviewer(level: Size, choice: Choice): { picked: ReviewModel; at: number } {
	const list = ladders().reviews[level].models;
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
 * `--effort` names first, in place of the entry it stands in for; or the ladder as it is. A `contributor`'s PR
 * seats two at every level, which a host's one-model ladder cannot fill, and a writer's `docsOnly` one seats one.
 */
export function seating(level: Size, choice: Choice, contributor: boolean, docsOnly: boolean): Lineup {
	const ladder = reviewLadder(level, contributor, docsOnly);
	if (choice.harness !== undefined) {
		const { picked } = pickReviewer(level, choice);
		return { ladder: { seats: 1, models: [picked] }, named: picked };
	}
	if (ladder.models.length < ladder.seats)
		throw new ReviewInputError(
			`this change needs ${ladder.seats} reviewers, and this host's models.json lists ${ladder.models.length} at level ${level}; add the other harness's to its reviews.${level}`,
		);
	if (choice.model === undefined && choice.effort === undefined) return { ladder };
	const { picked, at } = pickReviewer(level, choice);
	const rest = ladder.models.filter((_, i) => i !== at);
	return { ladder: { seats: ladder.seats, models: [picked, ...rest] }, named: picked };
}
