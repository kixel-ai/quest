// The harnesses, models, and efforts `quest` runs for each size, the same for
// every repository; a repository's AGENTS.md may override them in prose, which
// the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each milestone.
import { createHash } from "node:crypto";
import { type Doc, LEVELS, type Level, SIZES, type Size, TIERS, type Tier, onMaintainer, size, waits } from "../core";
import type { HarnessName } from "./agent";

/** One harness running one model at one effort. */
export interface Model {
	harness: HarnessName;
	model: string;
	effort: string;
	/** The model Claude Code's advisor tool consults, as `claude --advisor` names it; no other harness runs one. */
	advisor?: string;
}

/**
 * The CLIs a question or review runs: every agent harness, Google's Antigravity CLI, `agy`, and xAI's Grok Build CLI,
 * `grok`; neither of the last two ever writes.
 */
export type AskHarness = HarnessName | "agy" | "grok";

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
const grok = (effort: string): Asked => ({ harness: "grok", model: "grok-4.7", effort });

/**
 * Each size's writers, ranked: Claude, then Sol. A spawn starts the quest on the first that can run, falling to the
 * next only when its CLI is missing or logged out, since the model that writes a PR runs all its iterates; a writer
 * at its usage limit is waited out. A quarter of quests skip the first writer ({@link questWriters}). XS runs Sonnet
 * rather than the cheaper Haiku, whose surcharge past 100k input tokens leads users to cap its compaction window
 * there, barely above an agent's fixed load of prompt, context, and skill. No size runs Opus at low, which misses too
 * much. XL runs Opus at xhigh rather than Fable, which costs several times as much and draws on a limit a
 * subscription caps at half the weekly one.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [sonnet("high"), sol("xhigh")],
	S: [opus("medium"), sol("high")],
	M: [opus("high"), sol("xhigh")],
	L: [opus("high"), sol("xhigh")],
	XL: [opus("xhigh"), sol("xhigh")],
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

/** The level a PR of `(size, tier)` reviews at. */
export const reviewLevel = (size: Size, tier: Tier): Level =>
	LEVELS[SIZES.indexOf(size) + 1 + TIERS.indexOf(tier) - TIERS.indexOf("medium")]!;

/** The higher of two levels, since a PR's level never lowers. */
export const higher = (a: Level, b: Level): Level => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

/**
 * One level of a ladder: how many seats run at once, and the models that fill them, left to right, from those that
 * can run: a plain priority order, so a model past the first `seats` runs only in place of one before it that cannot.
 */
export interface Ladder {
	seats: number;
	models: readonly Asked[];
}

/**
 * The review ladder. Codex reviews first, but on XXS, where Grok runs ahead of Sol at Sol's effort and only there,
 * since the maintainer's Grok plan holds a small allowance. Neon and Fable run at the same effort and Codex one step
 * above them, so Fable medium matches Astra high, and neither runs at low. M and L seat Neon only in place of Sol or
 * Opus; XL and XXL seat all three vendors, with a second Codex and a second Claude model last.
 */
export const REVIEWS: Record<Level, Ladder> = {
	XXS: { seats: 1, models: [grok("medium"), sol("medium"), opus("medium")] },
	XS: { seats: 1, models: [sol("high"), opus("medium")] },
	S: { seats: 1, models: [sol("xhigh"), opus("high")] },
	M: { seats: 2, models: [sol("xhigh"), opus("medium"), neon("medium")] },
	L: { seats: 2, models: [sol("xhigh"), opus("high"), neon("high")] },
	XL: { seats: 3, models: [astra("high"), opus("high"), neon("medium"), sol("xhigh"), fable("medium")] },
	// The ceiling: a stall here hands the PR back to the maintainer.
	XXL: { seats: 3, models: [astra("xhigh"), fable("high"), neon("high"), sol("xhigh"), opus("xhigh")] },
};

/** The share of work, in 256ths, that skips each ladder's first model to measure the ones after it. */
const EXPLORED = 64;

/**
 * Whether ladder `name` skips its first model for `key`, the work's identity: a quarter of keys, the first byte of
 * `sha256("<name>:<key>")` below 64, so the draw holds across rounds, restarts, and hosts and each ladder draws apart
 * from the others. It only gives the later models samples: readouts credit each result to the model that ran, so no
 * field goes on the wire. Reviews and advice key on the PR, as `owner/repo#number`; writers on the quest's path, as
 * `quest/m0/foo.md`.
 */
export const explores = (name: string, key: string): boolean =>
	createHash("sha256").update(`${name}:${key}`).digest()[0]! < EXPLORED;

/** `ladder`'s models in the order they take its seats: the first moved last when the work `explore`s, so it runs only in place of a model that cannot. */
export const ranked = <T>(ladder: { models: readonly T[] }, explore: boolean): T[] =>
	explore ? [...ladder.models.slice(1), ladder.models[0]!] : [...ladder.models];

/** The first of `ladder`'s models `runs` allows, in {@link ranked} order, up to its seats; fewer when too few can run. */
export const fill = (ladder: Ladder, explore: boolean, runs: (entry: Asked) => boolean): Asked[] =>
	ranked(ladder, explore).filter(runs).slice(0, ladder.seats);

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

const SMALL: Ladder = { seats: 1, models: [neon("medium"), fable("medium"), astra("high")] };
const LARGE: Ladder = { seats: 1, models: [neon("high"), fable("high"), astra("xhigh")] };

/**
 * The advice ladder: the one model `quest advise` asks for a fresh approach at each review level, ranked, so the first
 * that can run answers, past any not installed, logged out, at its usage limit, or unable to run sandboxed on this
 * host. Neon then Fable, at the same effort, and Astra one step above them; no model runs at low. Small levels ask
 * for less thought than M and up, which cost more to get wrong.
 */
export const ADVICE: Record<Level, Ladder> = {
	XXS: SMALL,
	XS: SMALL,
	S: SMALL,
	M: LARGE,
	L: LARGE,
	XL: LARGE,
	XXL: LARGE,
};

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
 * The writers that start quest `doc`, ranked, its writer A/B arm and cohort, and whether it `explore`s, skipping its
 * size's first writer: a quarter of quests, hashed from the path by {@link explores}, so a restart or respawn draws
 * the same. An exploring quest ranks the writers with the first last ({@link ranked}), so it starts on Sol and falls to
 * Claude only where Sol cannot run; readouts credit it to the writer that ran. It leaves the advisor A/B, so the
 * advisor readout never counts a quest Sol wrote. Otherwise a quest whose size runs an advisor arm starts
 * on the arm's entry, then the size's list without it, so an arm whose advisor cannot run falls to the size's own
 * writer; that arm also hashes the path. A `Maintainer:` decision or prose wait leaves it a decision to settle, so it
 * runs the next size's list and no advisor arm, which keeps each arm at its PR's size; an action is only a step for
 * the maintainer, not part of the work.
 */
export function questWriters(doc: Doc): {
	arm: Arm | null;
	cohort: string | null;
	explore: boolean;
	models: readonly Model[];
} {
	const sized = size(doc);
	// `quest check` requires a size of every quest that is not an epic, and only those can be ready.
	if (sized === null) throw new Error(`${doc.path} has no size`);
	const explore = explores("writer", doc.path);
	const decision = waits(doc).some((wait) => onMaintainer(wait) && wait.kind !== "action");
	const at = decision ? SIZES[Math.min(SIZES.indexOf(sized) + 1, SIZES.length - 1)]! : sized;
	if (explore) return { arm: null, cohort: null, explore, models: ranked({ models: WRITERS[at] }, explore) };
	const arms = decision ? undefined : ARMS[sized];
	if (!arms) return { arm: null, cohort: null, explore, models: WRITERS[at] };
	const arm = ARM_NAMES[createHash("sha256").update(doc.path).digest()[0]! & 1]!;
	const entry = arms[arm];
	return { arm, cohort: COHORT, explore, models: [entry, ...WRITERS[sized].filter((e) => !sameEntry(e, entry))] };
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
