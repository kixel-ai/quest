import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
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
		hashPrefix: "",
		start,
		arms: [
			{ arm: "B", share, label: alternative },
			{ arm: "A", share: 256 - share, label: control },
		],
	}) as const satisfies Experiment;

/** Each writer pilot enrolls one size, retaining that assignment on smaller iterates. None runs now. */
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

/** How Claude reads the whole change on its first round. */
export const CLAUDE_ASK = reviewer("claude-ask", SIZES, "direct ask", "/code-review");

/** All active draws, at most one question per surface. */
export const EXPERIMENTS = [...WRITER_EXPERIMENTS, CLAUDE_ASK] as const;

/** Pilots no longer drawn, kept so the readouts still name and size their recorded arms. */
export const ENDED_EXPERIMENTS: readonly (Experiment & { end: string })[] = [
	{
		...writer("m-opus-astra", "opus-astra", "M", "Opus 5.6 medium", "Astra medium", "2026-12-21"),
		end: "2026-12-22",
	},
	{ ...writer("l-opus-astra", "opus-astra", "L", "Opus 5.6 high", "Astra high", "2026-12-21"), end: "2026-12-22" },
	{ ...writer("xl-opus-astra", "opus-astra", "XL", "Opus 5.6 xhigh", "Astra xhigh", "2026-12-21"), end: "2026-12-22" },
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

/** Draw from the bare quest path or a domain-separated PR key. */
export function drawExperiment<A extends string>(experiment: Experiment<A>, key: string): A {
	const { hashPrefix } = experiment;
	const input = hashPrefix ? `${hashPrefix}:${key}` : key;
	let byte = sha256(utf8ToBytes(input))[0]!;
	for (const { arm, share } of experiment.arms) {
		if (byte < share) return arm;
		byte -= share;
	}
	throw new Error(`Incomplete shares for ${experiment.id}`);
}
