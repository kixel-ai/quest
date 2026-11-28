// The harnesses, models, and efforts `quest` runs for each size, the same for
// every repository; a repository's AGENTS.md may override them in prose, which
// the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each milestone.
import { createHash } from "node:crypto";
import { type Doc, SIZES, type Size, TIERS, type Tier, onMaintainer, size, waits } from "../core";
import type { HarnessName } from "./agent";

/** One harness running one model at one effort. */
export interface Model {
	harness: HarnessName;
	model: string;
	effort: string;
	/** The model Claude Code's advisor tool consults, as `claude --advisor` names it; no other harness runs one. */
	advisor?: string;
}

/** The CLIs a question or review runs: every agent harness, and Google's Antigravity CLI, `agy`, which never writes. */
export type AskHarness = HarnessName | "agy";

/** One CLI running one model at one effort for a one-turn question, as an advisor. */
export interface Asked {
	harness: AskHarness;
	model: string;
	effort: string;
}

/** The size of a PR with neither a quest nor `--size`. */
export const DEFAULT_SIZE: Size = "M";

const sol = (effort: string): Model => ({ harness: "codex", model: "gpt-6.2-sol", effort });
const opus = (effort: string): Model => ({ harness: "claude", model: "claude-opus-5-5", effort });
const sonnet = (effort: string): Model => ({ harness: "claude", model: "claude-sonnet-5-5", effort });
const advised = (entry: Model, advisor: string): Model => ({ ...entry, advisor });
const neon = (effort: string): Asked => ({ harness: "agy", model: "gemini-4-neon", effort });
const astra = (effort: string): Model => ({ harness: "codex", model: "gpt-6.2-astra", effort });
const fable = (effort: string): Model => ({ harness: "claude", model: "claude-fable-5-2", effort });

/**
 * Each size's writers, ranked: a spawn starts the quest on the first that can
 * run, falling through only while nothing is written, since the model that
 * writes a PR runs all its iterates. Only Claude writes; a quest whose writers are all at their usage limit
 * waits for one rather than starting on another vendor. XS runs Sonnet rather
 * than the cheaper Haiku, whose surcharge past 100k input tokens leads users
 * to cap its compaction window there, barely above an agent's fixed load of
 * prompt, context, and skill. No size runs Opus at low, which misses too much.
 * XL runs Opus at xhigh rather than Fable, which costs several times as much
 * and draws on a limit a subscription caps at half the weekly one.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [sonnet("high")],
	S: [opus("medium")],
	M: [opus("high")],
	L: [opus("high")],
	XL: [opus("xhigh")],
};

/**
 * Whether model `reviewer` is too weak to review what model `writer` wrote: only Sonnet is, of any other model's
 * work. A model may review its own work, in a session of its own.
 */
export const weaker = (reviewer: string, writer: string): boolean =>
	reviewer !== writer && reviewer === "claude-sonnet-5-5";

/**
 * Whether an entry runs model `model` or a {@link weaker} one, as `--exclude-model` avoids. `model` is a listed
 * model's ID, so callers pass a record's or flag's spelling through `canonicalModel` first.
 */
export const unfit =
	(model: string) =>
	(entry: Asked): boolean =>
		entry.model === model || weaker(entry.model, model);

/** The review levels: a PR's size, one step down for low risk and one up for high, so XXS and XXL come only from those steps. */
export const LEVELS = ["XXS", "XS", "S", "M", "L", "XL", "XXL"] as const;
export type Level = (typeof LEVELS)[number];

/** The level a PR of `(size, tier)` reviews at. */
export const reviewLevel = (size: Size, tier: Tier): Level =>
	LEVELS[SIZES.indexOf(size) + 1 + TIERS.indexOf(tier) - TIERS.indexOf("medium")]!;

/** The higher of two levels, since a PR's level never lowers. */
export const higher = (a: Level, b: Level): Level => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

/**
 * One level of a ladder: how many seats run at once, and the models that fill them, left to right, from those that
 * can run, a second model of a vendor already seated only when no other vendor's can, so a model past the first
 * `seats` runs only in place of one before it that cannot.
 */
export interface Ladder {
	seats: number;
	models: readonly Asked[];
}

/**
 * The review ladder. Codex reviews first; Neon and Fable run at the same effort and Codex one step above them, so
 * Fable medium matches Astra high, and neither runs at low. M and L seat Neon only in place of Sol or Opus; XL
 * and XXL seat all three vendors, taking a second Codex or Claude model only without Neon or Codex.
 */
export const REVIEWS: Record<Level, Ladder> = {
	XXS: { seats: 1, models: [sol("medium"), opus("medium")] },
	XS: { seats: 1, models: [sol("high"), opus("medium")] },
	S: { seats: 1, models: [sol("xhigh"), opus("high")] },
	M: { seats: 2, models: [sol("xhigh"), opus("medium"), neon("medium")] },
	L: { seats: 2, models: [sol("xhigh"), opus("high"), neon("high")] },
	XL: { seats: 3, models: [astra("high"), opus("high"), neon("medium"), sol("xhigh"), fable("medium")] },
	// The ceiling: a stall here hands the PR back to the maintainer.
	XXL: { seats: 3, models: [astra("xhigh"), fable("high"), neon("high"), sol("xhigh"), opus("xhigh")] },
};

/** The share of PRs, in 256ths, that move each ladder's first model last to measure the ones after it. */
const EXPLORED = 64;

/**
 * Whether the PR `key` names, such as its branch, moves ladder `name`'s first model last: a quarter of PRs, drawn from a
 * hash of both, so its seats stay the same across rounds and hosts and each ladder draws apart from the others.
 */
export const explores = (name: string, key: string): boolean =>
	createHash("sha256").update(`${name}:${key}`).digest()[0]! < EXPLORED;

/** `ladder`'s models in the order they take its seats: the first moved last when the PR `explore`s, so it runs only in place of a model that cannot. */
export const ranked = (ladder: Ladder, explore: boolean): Asked[] =>
	explore ? [...ladder.models.slice(1), ladder.models[0]!] : [...ladder.models];

/**
 * The models that fill `ladder`'s seats from those `runs` allows, in {@link ranked} order, taking a second model of a
 * vendor already seated only when no other vendor's can run; fewer than its seats when too few can run.
 */
export function fill(ladder: Ladder, explore: boolean, runs: (entry: Asked) => boolean): Asked[] {
	const order = ranked(ladder, explore).filter(runs);
	const seated: Asked[] = [];
	for (const entry of order)
		if (seated.length < ladder.seats && !seated.some((each) => each.harness === entry.harness)) seated.push(entry);
	for (const entry of order) if (seated.length < ladder.seats && !seated.includes(entry)) seated.push(entry);
	return order.filter((entry) => seated.includes(entry));
}

/** One side of the writer A/B: A runs the size's own first writer, B the alternative. */
export type Arm = "A" | "B";
export const ARM_NAMES: readonly Arm[] = ["A", "B"];

/**
 * The models that set a PR's risk tier from its diff, ranked: the first that
 * can run classifies, past any logged out or at its usage limit. The tier never depends on who wrote the change,
 * so the list is the same for every PR, unlike the reviewers'. Haiku is the
 * cheapest, and the classifier's prompt stays below the 100k input tokens past
 * which it costs five times as much.
 */
export const CLASSIFIERS: readonly Model[] = [
	{ harness: "claude", model: "claude-haiku-5-5", effort: "low" },
	sol("low"),
];

/**
 * The stronger models `quest advise` asks for a fresh approach when an agent is stuck, ranked: the first that can run
 * answers, past any not installed, logged out, at its usage limit, or unable to run sandboxed on this host. Neon runs
 * only here and in the third review seat, through `agy`; writes stay Claude's.
 */
export const ADVISORS: readonly Asked[] = [neon("high"), astra("high"), fable("medium")];

/**
 * The models that sort a finished session's time into categories, ranked as
 * the classifiers are. Haiku is the cheapest, and each prompt stays below its
 * 100k-token surcharge.
 */
export const SPLITTERS: readonly Model[] = [
	{ harness: "claude", model: "claude-haiku-5-5", effort: "low" },
	sol("low"),
];

/**
 * The stronger models that sort a sample of the same steps again, so each
 * split reports how often its classifier disagrees with a better judge.
 */
export const SPLIT_CHECKERS: readonly Model[] = [sonnet("medium"), sol("medium")];

/**
 * The writer A/B's running cohort, which every Implementer line on an armed PR names, as
 * `(arm B, cohort advisor-2026-11)`, so its readout never counts a PR an earlier A/B drew.
 */
export const COHORT = "advisor-2026-11";

/**
 * The writer A/B: each armed size's quests split between its first writer and a writer paired with Claude
 * Code's advisor tool, a stronger model the writer consults mid-task, until the readout in
 * quest/m0/routing-evidence/README.md deletes it. XS through M test whether Sonnet with Opus advising matches the
 * size's own writer for less; L and XL test whether Fable advising Opus pays for its price.
 */
export const ARMS: Partial<Record<Size, Record<Arm, Model>>> = {
	XS: { A: sonnet("high"), B: advised(sonnet("high"), "claude-opus-5-5") },
	S: { A: opus("medium"), B: advised(sonnet("high"), "claude-opus-5-5") },
	M: { A: opus("high"), B: advised(sonnet("high"), "claude-opus-5-5") },
	L: { A: opus("high"), B: advised(opus("high"), "claude-fable-5-2") },
	XL: { A: opus("xhigh"), B: advised(opus("xhigh"), "claude-fable-5-2") },
};

/** Whether two entries run the same harness, model, effort, and advisor. */
export const sameEntry = (a: Model, b: Model): boolean =>
	a.harness === b.harness && a.model === b.model && a.effort === b.effort && a.advisor === b.advisor;

/**
 * The writers that start quest `doc`, ranked, and its writer A/B arm and cohort. A quest
 * whose size runs an arm starts on the arm's entry, then the size's list
 * without it, so an arm whose advisor cannot run falls to the size's own writer; the arm hashes the quest's path,
 * so a restart or respawn draws the same one. A `Maintainer:` decision or prose wait leaves it a decision to
 * settle, so it runs the next size's list and no arm, which keeps each arm at
 * its PR's size; an action is only a step for the maintainer, not part of the work.
 */
export function questWriters(doc: Doc): { arm: Arm | null; cohort: string | null; models: readonly Model[] } {
	const sized = size(doc);
	// `quest check` requires a size of every quest that is not an epic, and only those can be ready.
	if (sized === null) throw new Error(`${doc.path} has no size`);
	if (waits(doc).some((wait) => onMaintainer(wait) && wait.kind !== "action"))
		return {
			arm: null,
			cohort: null,
			models: WRITERS[SIZES[Math.min(SIZES.indexOf(sized) + 1, SIZES.length - 1)]!],
		};
	const arms = ARMS[sized];
	if (!arms) return { arm: null, cohort: null, models: WRITERS[sized] };
	const arm = ARM_NAMES[createHash("sha256").update(doc.path).digest()[0]! & 1]!;
	const entry = arms[arm];
	return { arm, cohort: COHORT, models: [entry, ...WRITERS[sized].filter((e) => !sameEntry(e, entry))] };
}

/**
 * The entry that runs `model` on work of `size`: its own in that size's list,
 * else its entry at the nearest size that lists it, the larger on a tie, or
 * null when no list names it.
 */
export function writerAt(size: Size, model: string): Model | null {
	const at = SIZES.indexOf(size);
	const listed = SIZES.flatMap((each, index) => {
		const entry = WRITERS[each].find((e) => e.model === model);
		return entry ? [{ entry, distance: Math.abs(index - at), index }] : [];
	});
	listed.sort((a, b) => a.distance - b.distance || b.index - a.index);
	return listed[0]?.entry ?? null;
}
