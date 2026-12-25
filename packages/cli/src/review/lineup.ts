// Which models the size's ranked list seats for a run.

import type { Size } from "@kixel-ai/quest-core";
import { canonicalModel, sameModel } from "../telemetry/models-record";
import { ReviewInputError } from "./errors";
import type { ReviewHarness } from "./harness";
import { fill, type Ladder, type Model, REVIEWS, type ReviewModel, reviewLadder, unfit, weaker } from "./models";

/** What picks a round's reviewer from its size's list. */
export interface Choice {
	harness?: ReviewHarness;
	model?: string;
	effort?: string;
	/** The models never to pick, with every model weaker than them; without any, those weaker than the PR's writers'. */
	exclude?: string[];
}

/**
 * Whether an entry's model is one to avoid: one of `exclude` or weaker than it, or else one weaker than any of the
 * PR's known `writers` ({@link knownWriters}). A writer's own model may review, in a session of its own. With no
 * writer known, nothing is avoided.
 */
export function authored(choice: Choice, writers: readonly string[] = []): (entry: Model) => boolean {
	// Another spelling of a model, such as `openai/gpt-6.2-sol` from a flag, a record, or a saved session, is that
	// model; the CLI still gets the spelling given, which a gateway may need.
	const as = (entry: Model): Model => ({ ...entry, model: canonicalModel(entry.model) });
	const exclude = (choice.exclude ?? []).map((model) => unfit(canonicalModel(model)));
	if (exclude.length > 0) return (entry) => exclude.some((each) => each(as(entry)));
	const known = writers.filter((model) => model !== "unknown").map(canonicalModel);
	return (entry) => known.some((writer) => weaker(as(entry).model, writer));
}

/**
 * The reviewer `--harness`, `--model`, or `--effort` names at `level`, and the index of the ladder entry it stands in
 * for: the ladder's first entry whose model is not avoided, or `--harness`'s first such entry, else its first, with
 * `--model` and `--effort` overriding its model and effort. A `--model` the ladder names runs on its own entry's
 * harness and effort; one it does not runs at that first entry's. An override never brings back an avoided model.
 */
export function pickReviewer(
	level: Size,
	choice: Choice,
	avoided: (entry: Model) => boolean,
): { picked: ReviewModel; at: number } {
	const list = REVIEWS[level].models;
	const ours = list.filter((e) => choice.harness === undefined || e.harness === choice.harness);
	const named = choice.model === undefined ? undefined : ours.find((e) => sameModel(e.model, choice.model!));
	const first = choice.harness === undefined ? undefined : ours[0];
	const entry = named ?? (choice.model === undefined ? undefined : first) ?? ours.find((e) => !avoided(e)) ?? first;
	if (entry === undefined && choice.harness === undefined) {
		const models = [...new Set(list.map((e) => e.model))].join(", ");
		throw new ReviewInputError(`every ${level} reviewer (${models}) is avoided; pass --harness and --model`);
	}
	const harness = choice.harness ?? entry!.harness;
	const model = choice.model ?? entry?.model;
	const effort = choice.effort ?? entry?.effort;
	if (model === undefined || effort === undefined) {
		throw new ReviewInputError(`no ${harness} reviewer at level ${level}; pass --model and --effort`);
	}
	const picked = { harness, model, effort };
	if (avoided(picked))
		throw new ReviewInputError(
			`${model} is avoided, as excluded or weaker than a writer; pass --model to name another ${harness} model`,
		);
	return { picked, at: entry === undefined ? -1 : list.indexOf(entry) };
}

/** The ladder a run at a level seats from, and the reviewer the options name. */
interface Lineup {
	ladder: Ladder<ReviewModel>;
	/** The reviewer the options name, which must run in the first seat, since a run that names one never measures another. */
	named?: ReviewModel;
}

/**
 * What a run at `level` seats from: `--harness`'s reviewer alone; the ladder with the reviewer `--model` or
 * `--effort` names first, in place of the entry it stands in for; or the ladder as it is. Too few models left once the
 * avoided ones are, to fill its seats, is a usage error. A `guarded` change seats two at every level.
 */
export function seating(level: Size, choice: Choice, avoided: (entry: Model) => boolean, guarded: boolean): Lineup {
	const ladder = reviewLadder(level, guarded);
	const lineup = ((): Lineup => {
		if (choice.harness !== undefined) {
			const { picked } = pickReviewer(level, choice, avoided);
			return { ladder: { seats: 1, models: [picked] }, named: picked };
		}
		if (choice.model === undefined && choice.effort === undefined) return { ladder };
		const { picked, at } = pickReviewer(level, choice, avoided);
		const rest = ladder.models.filter((_, i) => i !== at);
		return { ladder: { seats: ladder.seats, models: [picked, ...rest] }, named: picked };
	})();
	const left = fill(lineup.ladder, (entry) => !avoided(entry)).length;
	if (left >= lineup.ladder.seats) return lineup;
	throw new ReviewInputError(
		`level ${level} seats ${lineup.ladder.seats} reviewer${lineup.ladder.seats === 1 ? "" : "s"}, and only ${left} of its models are not avoided, as excluded or weaker than a writer; pass --harness to run one reviewer alone`,
	);
}
