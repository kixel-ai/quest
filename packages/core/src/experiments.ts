import { createHash } from "node:crypto";
import { SIZES, type Size } from "./doc";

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

const writer = <const Id extends string>(
	id: Id,
	question: string,
	size: Size,
	control: string,
	alternative: string,
	start = "2026-12-15",
	share = 64,
) =>
	({
		id,
		question,
		surface: "writer",
		sizes: [size],
		control: "A",
		hashPrefix: id,
		start,
		arms: [
			{ arm: "B", share, label: alternative },
			{ arm: "A", share: 256 - share, label: control },
		],
	}) as const satisfies Experiment;

const START = "2026-12-25";
const SPLIT_START = "2026-12-26";
const EFFORT_DOWN_START = "2026-12-27";
const ASTRA_DOWN_START = "2026-12-28";
const OPUS_XHIGH_START = "2027-01-01";
const ASTRA_HIGH_OPUS_HIGH_START = "2027-01-01";
const ASTRA_START = "Astra high start (+ Opus iterate)";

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

/** These cohorts drew from the bare quest path, before each had its own hash prefix. */
const UNPREFIXED = { hashPrefix: "", end: "2026-12-22" };

/** Pilots no longer drawn, kept so the readouts still name and size their recorded arms. */
export const ENDED_EXPERIMENTS: readonly (Experiment & { end: string })[] = [
	{
		...writer(
			"s-astra-high-opus-high",
			"astra-high-opus-high",
			"S",
			ASTRA_START,
			"Opus 5.6 high",
			ASTRA_HIGH_OPUS_HIGH_START,
		),
		end: "2027-01-01",
	},
	{
		...writer(
			"m-astra-high-opus-high",
			"astra-high-opus-high",
			"M",
			ASTRA_START,
			"Opus 5.6 high",
			ASTRA_HIGH_OPUS_HIGH_START,
		),
		end: "2027-01-01",
	},
	{
		...writer(
			"l-astra-high-opus-high",
			"astra-high-opus-high",
			"L",
			ASTRA_START,
			"Opus 5.6 high",
			ASTRA_HIGH_OPUS_HIGH_START,
		),
		end: "2027-01-01",
	},
	{
		...writer(
			"xl-astra-high-opus-high",
			"astra-high-opus-high",
			"XL",
			ASTRA_START,
			"Opus 5.6 high",
			ASTRA_HIGH_OPUS_HIGH_START,
		),
		end: "2027-01-01",
	},
	{
		...writer("m-opus-xhigh", "opus-xhigh", "M", "Opus 5.6 high", "Opus 5.6 xhigh", OPUS_XHIGH_START),
		end: ASTRA_HIGH_OPUS_HIGH_START,
	},
	{
		...writer("l-opus-xhigh", "opus-xhigh", "L", "Opus 5.6 high", "Opus 5.6 xhigh", OPUS_XHIGH_START),
		end: ASTRA_HIGH_OPUS_HIGH_START,
	},
	{
		...writer("xl-opus-xhigh", "opus-xhigh", "XL", "Opus 5.6 high", "Opus 5.6 xhigh", OPUS_XHIGH_START),
		end: ASTRA_HIGH_OPUS_HIGH_START,
	},
	{
		...reviewer("review-opus-medium", ["M", "L", "XL"], "Opus 5.6 medium", "Opus 5.6 high", EFFORT_DOWN_START),
		end: OPUS_XHIGH_START,
	},
	{
		...writer("s-astra-high-opus-base", "astra-high-opus-base", "S", ASTRA_START, "Opus 5.6 medium", ASTRA_DOWN_START),
		end: OPUS_XHIGH_START,
	},
	{
		...writer("m-astra-high-opus-base", "astra-high-opus-base", "M", ASTRA_START, "Opus 5.6 medium", ASTRA_DOWN_START),
		end: OPUS_XHIGH_START,
	},
	{
		...writer("l-astra-high-opus-base", "astra-high-opus-base", "L", ASTRA_START, "Opus 5.6 high", ASTRA_DOWN_START),
		end: OPUS_XHIGH_START,
	},
	{
		...writer("xl-astra-high-opus-base", "astra-high-opus-base", "XL", ASTRA_START, "Opus 5.6 high", ASTRA_DOWN_START),
		end: OPUS_XHIGH_START,
	},
	{
		...writer("s-astra-opus-base", "astra-opus-base", "S", "Astra xhigh", "Opus 5.6 medium", EFFORT_DOWN_START),
		end: ASTRA_DOWN_START,
	},
	{
		...writer("m-astra-opus-base", "astra-opus-base", "M", "Astra xhigh", "Opus 5.6 medium", EFFORT_DOWN_START),
		end: ASTRA_DOWN_START,
	},
	{
		...writer("l-astra-opus-base", "astra-opus-base", "L", "Astra xhigh", "Opus 5.6 high", EFFORT_DOWN_START),
		end: ASTRA_DOWN_START,
	},
	{
		...writer("xl-astra-opus-base", "astra-opus-base", "XL", "Astra xhigh", "Opus 5.6 high", EFFORT_DOWN_START),
		end: ASTRA_DOWN_START,
	},
	{ ...writer("s-astra-opus", "astra-opus", "S", "Astra xhigh", "Opus 5.6 high", SPLIT_START), end: EFFORT_DOWN_START },
	{ ...writer("m-astra-opus", "astra-opus", "M", "Astra xhigh", "Opus 5.6 high", SPLIT_START), end: EFFORT_DOWN_START },
	{
		...writer("l-astra-opus", "astra-opus", "L", "Astra xhigh", "Opus 5.6 xhigh", SPLIT_START),
		end: EFFORT_DOWN_START,
	},
	{
		...writer("xl-astra-opus", "astra-opus", "XL", "Astra xhigh", "Opus 5.6 xhigh", SPLIT_START),
		end: EFFORT_DOWN_START,
	},
	{
		...reviewer("review-m-single-opus", ["M"], "Opus alone", "Opus, then Astra", START),
		end: "2026-12-27",
	},
	{ ...writer("s-opus-effort-down", "opus-effort-down", "S", "Opus 5.6 medium", "Opus 5.6 low", START), end: START },
	{ ...writer("m-opus-effort-down", "opus-effort-down", "M", "Opus 5.6 medium", "Opus 5.6 low", START), end: START },
	{ ...writer("l-opus-effort-down", "opus-effort-down", "L", "Opus 5.6 high", "Opus 5.6 medium", START), end: START },
	{ ...writer("xl-opus-effort-down", "opus-effort-down", "XL", "Opus 5.6 xhigh", "Opus 5.6 high", START), end: START },
	{ ...reviewer("claude-ask", SIZES, "direct ask", "/code-review"), end: "2026-12-25" },
	{
		...writer("m-opus-astra", "opus-astra", "M", "Opus 5.6 medium", "Astra medium", "2026-12-21"),
		...UNPREFIXED,
	},
	{ ...writer("l-opus-astra", "opus-astra", "L", "Opus 5.6 high", "Astra high", "2026-12-21"), ...UNPREFIXED },
	{ ...writer("xl-opus-astra", "opus-astra", "XL", "Opus 5.6 xhigh", "Astra xhigh", "2026-12-21"), ...UNPREFIXED },
	{
		id: "review-shift-down",
		question: "review-shift-down",
		surface: "reviewer",
		sizes: SIZES,
		control: "nominal",
		hashPrefix: "review",
		start: "2026-12-20",
		end: "2026-12-22",
		arms: [
			{ arm: "down", share: 64, label: "One rung down" },
			{ arm: "nominal", share: 192, label: "Nominal level" },
		],
	},
	{
		...reviewer("review-astra-effort", ["S", "L", "XL"], "lower Astra effort", "prior Astra effort", "2026-12-20", 192),
		end: "2026-12-22",
	},
	{
		...reviewer("dispute-medium", ["M", "L", "XL"], "medium tiebreaker", "high tiebreaker", "2026-12-20", 192),
		end: "2026-12-22",
	},
	{
		...reviewer("early-advise", SIZES, "Stalls + R1<=4 (M+) / R2<=7", "Stalls only", "2026-12-19", 192),
		end: "2026-12-22",
	},
];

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
