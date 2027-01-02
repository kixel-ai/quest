// This host's model routing config, `models.json` in Quest's configuration directory or the file `QUEST_MODELS_FILE`
// names, whose ladders replace the built-in ones in models.ts.

import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { type Infer, parse, type Schema, s } from "@kixel-ai/quest-protocol/schema";
import { configDirectory, readObject } from "../sys/user-config";
import { HARNESSES, REVIEW_HARNESSES } from "./harness";
import type { Ladder, Model, ReviewModel } from "./models";
import { modelKey } from "./roles";

/** The efforts a config may name: never `max`, which costs as much as a stronger model without matching it. */
const EFFORTS = ["low", "medium", "high", "xhigh"] as const;

/** Printed unquoted in the `quest records route` commands sessions run, so it holds nothing a shell reads. */
const modelId = s.string({
	min: 1,
	pattern: /^[A-Za-z0-9][\w.:/@+-]*$/,
	expected: "a model ID of letters, digits, and . _ : / @ + -",
});

const entry = <const H extends string>(harnesses: readonly H[]) =>
	s.object({ harness: s.enum(harnesses), model: modelId, effort: s.enum(EFFORTS) });

const ranked = s.array(entry(HARNESSES), {
	min: 1,
	unique: ({ harness, model, effort }) => `${harness}/${model}/${effort}`,
});

/** The writers a size's quests start on, and the share of quests each leads. */
const starting = s.refine(
	s.array(s.object({ ...entry(HARNESSES).shape, percent: s.integer({ min: 1, max: 100 }) }), {
		min: 1,
		unique: ({ harness, model, effort }) => `${harness}/${model}/${effort}`,
	}),
	(split, at) => {
		const total = split.reduce((sum, { percent }) => sum + percent, 0);
		if (total !== 100) at.fail(`holds percents that total ${total}, not 100`);
	},
);

const reviewList = s.object({
	seats: s.integer({ min: 1, max: 2 }),
	// Seats are told apart by harness: a contributor's security finding is settled only by the harness that raised it.
	models: s.array(entry(REVIEW_HARNESSES), { min: 1, unique: ({ harness }) => harness }),
});

const seated = s.refine(reviewList, ({ seats, models }, at) => {
	if (models.length < seats) at.fail(`holds fewer than ${seats} models, one per seat`, "models");
	// A gateway can serve one model to two harnesses, which would seat a single opinion twice.
	if (new Set(models.map(({ model }) => modelKey(model))).size < models.length)
		at.fail("lists one model under two harnesses", "models");
});

const bySize = <T>(ladder: Schema<T>) => s.record(s.enum(SIZES), ladder);

/** Resolved probes and config files share the same constraints on model IDs and split weights. */
export const writerLadders: Schema<Partial<Record<Size, readonly Model[]>>> = bySize(ranked);
export const startLadders = bySize(starting);

/** A snapshot can report too few reviewers. Ranking excludes that host only at the affected level. */
export const probedReviews = bySize(reviewList);

/** Local configuration must fill every configured seat. */
export const reviewLadders: Schema<Partial<Record<Size, Ladder<ReviewModel>>>> = bySize(seated);

/** What the config file holds. A size it leaves out keeps its built-in ladder. */
const modelsConfig = s.object({
	/** The models that write code, best first. */
	writers: s.optional(writerLadders),
	/** How a size's quests split between starting writers. Iterates and fallbacks still follow `writers`. */
	writerStarts: s.optional(startLadders),
	/** The models that run advice quests and second opinions, best first. */
	advice: s.optional(writerLadders),
	/** The reviewers, in the order they fill the seats. */
	reviews: s.optional(reviewLadders),
	/** Enable built-in A/Bs on unmodified ladders. Defaults to whether telemetry ingest is configured. */
	experiments: s.optional(s.boolean),
});
export type ModelsConfig = Infer<typeof modelsConfig>;

/** The config file's path, and whether `QUEST_MODELS_FILE` names it. */
export function modelsFile(env: NodeJS.ProcessEnv): { path: string; named: boolean } {
	const named = env.QUEST_MODELS_FILE;
	return named ? { path: named, named: true } : { path: join(configDirectory(env), "models.json"), named: false };
}

/** The config at `file`, empty when the default file is absent. Any other file it cannot read or accept throws. */
export function readModelsConfig({ path, named }: ReturnType<typeof modelsFile>): ModelsConfig {
	if (named) {
		try {
			accessSync(path, constants.R_OK);
		} catch (error) {
			throw new Error(`cannot read QUEST_MODELS_FILE: ${(error as Error).message}`);
		}
	}
	return parse(modelsConfig, readObject(path), path);
}
