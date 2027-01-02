import { createHash } from "node:crypto";
import type { Size } from "./doc";

/** An experiment. Ordered shares partition the 256 possible first digest bytes. */
export interface Experiment<A extends string = string> {
	id: string;
	/** What it asks, shared by cohorts that ask it of different sizes. */
	question: string;
	surface: "writer" | "reviewer";
	sizes: readonly Size[];
	control: string;
	arms: readonly { arm: A; share: number; label: string }[];
	start: string;
	/** The day its draws stopped, once ended. */
	end?: string;
	hashPrefix: string;
}

const OPUS_XHIGH_START = "2027-01-01";

export { EXCLUDED } from "@kixel-ai/quest-protocol/constants";

/** Each writer pilot enrolls one size at start; iterates run their size's writer ladder while keeping the cohort for attribution. */
export const WRITER_EXPERIMENTS: readonly Experiment<"A" | "B">[] = [];

const reviewer = <const Id extends string>(
	id: Id,
	sizes: readonly Size[],
	treatment: string,
	control: string,
	start = "2026-12-17",
	share = 64,
) =>
	({
		id,
		question: id,
		surface: "reviewer",
		sizes,
		control: "A",
		hashPrefix: id,
		start,
		arms: [
			{ arm: "B", share, label: treatment },
			{ arm: "A", share: 256 - share, label: control },
		],
	}) as const satisfies Experiment;

/** Whether an unguarded writer's M–XL PR reviews with Claude Opus 5.6 at `xhigh` instead of `high`. */
export const REVIEW_OPUS_XHIGH = reviewer(
	"review-opus-xhigh",
	["M", "L", "XL"],
	"Opus 5.6 xhigh",
	"Opus 5.6 high",
	OPUS_XHIGH_START,
);

/** The writer cohort that enrolls quests of `size`, if one runs. */
export const writerCohort = (size: Size): Experiment<"A" | "B"> | undefined =>
	WRITER_EXPERIMENTS.find((each) => each.sizes.includes(size));

/**
 * Run one question per surface at most, with independent 75/25 draws. Judge by 7-day `## Caused by` escapes,
 * wall-clock cycle time, rounds and fixed findings. Propose model and effort tuning for the smartest option
 * that just spends the weekly quota by reset. Use host `models.json` for quota overrides. Never sacrifice
 * quality or speed for fewer tokens.
 */
export const EXPERIMENTS: readonly Experiment[] = [...WRITER_EXPERIMENTS, REVIEW_OPUS_XHIGH];

/** Draw from the quest path or PR key, under the experiment's own prefix so no two draws correlate. */
export function drawExperiment<A extends string>(experiment: Experiment<A>, key: string): A {
	const { hashPrefix } = experiment;
	const input = hashPrefix ? `${hashPrefix}:${key}` : key;
	let byte = createHash("sha256").update(input).digest()[0]!;
	for (const { arm, share } of experiment.arms) {
		if (byte < share) return arm;
		byte -= share;
	}
	throw new Error(`Incomplete shares for ${experiment.id}`);
}
