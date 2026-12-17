import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { SIZES, type Size } from "./doc";

/** An active experiment. Ordered shares partition the 256 possible first digest bytes. */
export interface Experiment<A extends string = string> {
	id: string;
	surface: "writer" | "reviewer";
	sizes: readonly Size[];
	control: string;
	arms: readonly { arm: A; share: number; label: string }[];
	start: string;
	hashPrefix: string;
}

const writer = <const Id extends string>(
	id: Id,
	size: Size,
	control: string,
	alternative: string,
	start = "2026-12-15",
) =>
	({
		id,
		surface: "writer",
		sizes: [size],
		control: "A",
		hashPrefix: "",
		start,
		arms: [
			{ arm: "B", share: 64, label: alternative },
			{ arm: "A", share: 192, label: control },
		],
	}) as const satisfies Experiment;

/** Each writer pilot enrolls one size, retaining that assignment on smaller iterates. */
export const WRITER_EXPERIMENTS = [
	writer("s-neon-astra", "S", "Astra medium", "Neon medium", "2026-12-17"),
	writer("m-neon-writer", "M", "Astra medium", "Neon high"),
	writer("l-astra-medium", "L", "Astra high", "Astra medium"),
	writer("xl-astra-high", "XL", "Astra xhigh", "Astra high"),
];

/** Review level relative to the PR's nominal size. */
export const REVIEW_SHIFT = {
	id: "review-shift",
	surface: "reviewer",
	sizes: SIZES,
	control: "nominal",
	hashPrefix: "review",
	start: "2026-12-06",
	arms: [
		{ arm: "down", share: 64, label: "One rung down" },
		{ arm: "up", share: 64, label: "One rung up" },
		{ arm: "nominal", share: 128, label: "Nominal level" },
	],
} as const satisfies Experiment;

const reviewer = <const Id extends string>(id: Id, sizes: readonly Size[], treatment: string, control: string) =>
	({
		id,
		surface: "reviewer",
		sizes,
		control: "A",
		hashPrefix: id,
		start: "2026-12-17",
		arms: [
			{ arm: "B", share: 64, label: treatment },
			{ arm: "A", share: 192, label: control },
		],
	}) as const satisfies Experiment;

/** How Claude reads the whole change on its first round. */
export const CLAUDE_ASK = reviewer("claude-ask", SIZES, "direct ask", "/code-review");

/** Claude effort on the effective XL review ladder. */
export const XL_OPUS_XHIGH = reviewer("xl-opus-xhigh", ["XL"], "opus xhigh", "opus high");

/** All active draws. */
export const EXPERIMENTS = [...WRITER_EXPERIMENTS, REVIEW_SHIFT, CLAUDE_ASK, XL_OPUS_XHIGH] as const;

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
