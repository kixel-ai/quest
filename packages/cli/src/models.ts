// The harnesses, models, and efforts `quest` runs for each role and size, the same for
// every repository; a repository's AGENTS.md may override them in prose, which
// the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each milestone.
import { createHash } from "node:crypto";
import {
	type Doc,
	SIZES,
	type Size,
	type QuestRole,
	TIERS,
	type Tier,
	questRole,
	size,
} from "@kixel-ai/quest-core/core";
import type { HarnessName, ReviewHarness } from "./agent";

/** The ranked model lists `quest` ships: `code` writers, `review` seats, and `advice` (advisors and planning). */
export const MODEL_ROLES = ["code", "review", "advice"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

/** One harness running one model at one effort. */
export interface Model {
	harness: HarnessName;
	model: string;
	effort: string;
}

/** One reviewing or classifying CLI running one model at one effort. */
export interface ReviewModel extends Model {
	harness: ReviewHarness;
}

/** The size of a PR with neither a quest nor `--size`. */
export const DEFAULT_SIZE: Size = "M";

const sol = (effort: string): ReviewModel => ({ harness: "codex", model: "gpt-6.2-sol", effort });
const opus = (effort: string): ReviewModel => ({ harness: "claude", model: "claude-opus-5-5", effort });
const sonnet = (effort: string): ReviewModel => ({ harness: "claude", model: "claude-sonnet-5-5", effort });
const neon = (effort: string): Model => ({ harness: "agy", model: "gemini-4-neon", effort });
const astra = (effort: string): ReviewModel => ({ harness: "codex", model: "gpt-6.3-astra", effort });
const fable = (effort: string): ReviewModel => ({ harness: "claude", model: "claude-fable-5-2", effort });

/**
 * Each size's code writers, ranked by $200/mo subscription cost and quality: Claude first (Opus/Sonnet carry a ~66x
 * subsidy on Claude Ultra), then Neon high on L and XL (~48x on Google AI Ultra 20x), then Astra 6.3 (~46x on ChatGPT
 * Pro 20x, vs Sol 6.2's ~19x). A spawn or iterate runs the first that can run, falling to the next when its CLI is
 * missing or logged out or it reaches its usage limit. XS runs Sonnet rather than the cheaper Haiku, whose surcharge
 * past 100k input tokens leads users to cap its compaction window there, barely above an agent's fixed load of prompt,
 * context, and skill. No size runs Opus at low, which misses too much. XL runs Opus at xhigh rather than Fable, which
 * costs several times as much and draws on a limit a subscription caps at half the weekly one.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [sonnet("high"), astra("medium")],
	S: [opus("medium"), astra("medium")],
	M: [opus("high"), astra("high")],
	L: [opus("high"), neon("high"), astra("high")],
	XL: [opus("xhigh"), neon("high"), astra("xhigh")],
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
	(entry: Model): boolean =>
		entry.model === model || weaker(entry.model, model);

/** The level a PR of `(size, tier)` reviews at: its size, one down for low risk and one up for high, within XS..XL. */
export const reviewLevel = (size: Size, tier: Tier): Size =>
	shifted(size, (TIERS.indexOf(tier) - TIERS.indexOf("medium")) as Shift);

/** The higher of two levels, since a PR's level never lowers. */
export const higher = (a: Size, b: Size): Size => (SIZES.indexOf(a) >= SIZES.indexOf(b) ? a : b);

/**
 * One level of a ladder: how many seats run at once, and the models that fill them, left to right, from those that
 * can run: a plain priority order, so a model past the first `seats` runs only in place of one before it that cannot.
 */
export interface Ladder<T extends Model = Model> {
	seats: number;
	models: readonly T[];
}

/**
 * The review ladder: every level seats two reviewers of different families, one Codex model and one Claude model,
 * with no fallback, so either one unable to run is an outage. Efforts rise strictly from rung to rung. Astra 6.3 is
 * the Codex seat on every level: on $200/mo subscriptions Astra 6.3 gets ~46x API value vs Sol 6.2's ~19x, making
 * Astra medium cheaper than Sol xhigh and Astra high comparable (on XL PRs `gpt-6.2-astra high` found 3.96 vs 2.36
 * fixed findings/PR at 16.8% vs 39.5% refuted against `gpt-6.2-sol xhigh`); M upgrades the cheaper Opus seat
 * (medium -> high, ~66x subsidy) before L upgrades Astra (medium -> high).
 * Neon and Fable advise but never review: Neon raised few valid findings the other seats missed and its usage is the
 * maintainer's own, and Fable raised fewer than Opus at several times the cost. Sonnet never reviews: most of its
 * findings were refuted, and it is weaker than every other writer.
 */
export const REVIEWS: Record<Size, Ladder<ReviewModel>> = {
	XS: { seats: 2, models: [astra("low"), opus("medium")] },
	S: { seats: 2, models: [astra("medium"), opus("medium")] },
	M: { seats: 2, models: [astra("medium"), opus("high")] },
	L: { seats: 2, models: [astra("high"), opus("high")] },
	XL: { seats: 2, models: [astra("xhigh"), opus("xhigh")] },
};

/** The share of PRs, in 256ths, that each review shift draws: down one rung, or up one rung. */
const EXPLORED = 64;

/** How many rungs a PR's review moves from its nominal level, to measure the rungs beside it. */
export type Shift = -1 | 0 | 1;

/**
 * The rungs PR `key`, as `owner/repo#number`, moves its review by: the first byte of `sha256("review:<key>")` below
 * 64 moves it down one, 64 to 127 up one, and the rest not at all, so a quarter of PRs each sample the rung below and
 * above while every round and host of a PR draws the same. Readouts credit each round to the level it posts, so no
 * field goes on the wire.
 */
export const reviewShift = (key: string): Shift => {
	const byte = createHash("sha256").update(`review:${key}`).digest()[0]!;
	return byte < EXPLORED ? -1 : byte < 2 * EXPLORED ? 1 : 0;
};

/** `level` moved `shift` rungs, held within XS..XL. */
export const shifted = (level: Size, shift: Shift): Size =>
	SIZES[Math.min(Math.max(SIZES.indexOf(level) + shift, 0), SIZES.length - 1)]!;

/** The first of `ladder`'s models `runs` allows, in priority order, up to its seats; fewer when too few can run. */
export const fill = <T extends Model>(ladder: Ladder<T>, runs: (entry: T) => boolean): T[] =>
	ladder.models.filter(runs).slice(0, ladder.seats);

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
export const CLASSIFIERS: readonly ReviewModel[] = [
	{ harness: "claude", model: "claude-haiku-5-5", effort: "low" },
	sol("low"),
];

const SMALL: Ladder = { seats: 1, models: [neon("medium"), astra("high"), fable("medium")] };
const LARGE: Ladder = { seats: 1, models: [neon("high"), astra("xhigh"), fable("high")] };

/**
 * The advice ladder: the ranked models for `quest advise` and thinking/planning quests, so the first that
 * can run answers, past any not installed, logged out, at its usage limit, or unable to run sandboxed on this host.
 * Neon, then Astra one effort step above it, then Fable at Neon's effort; no model runs at low. Small levels ask for less
 * thought than M and up, which cost more to get wrong.
 */
export const ADVICE: Record<Size, Ladder> = {
	XS: SMALL,
	S: SMALL,
	M: LARGE,
	L: LARGE,
	XL: LARGE,
};

const SMALL_TIEBREAK: readonly Model[] = [neon("medium"), fable("medium")];
const LARGE_TIEBREAK: readonly Model[] = [neon("high"), fable("high")];

/**
 * The tiebreaker ladder: who rules on a finding one review seat holds and the other refutes, ranked, so the
 * first that can run answers. Neon then Fable, never Astra, whose 6.2 rulings were slow and often misled; high effort from
 * L up and medium below. Neither able to run is an outage, so no disputed finding goes unruled.
 */
export const TIEBREAKER: Record<Size, readonly Model[]> = {
	XS: SMALL_TIEBREAK,
	S: SMALL_TIEBREAK,
	M: SMALL_TIEBREAK,
	L: LARGE_TIEBREAK,
	XL: LARGE_TIEBREAK,
};

/** One running writer A/B cohort: its name, enrolled size, arm B's share in 256ths, and its A and B entries. */
export interface WriterCohort {
	cohort: string;
	size: Size;
	shareB: number;
	arms: Record<Arm, Model>;
}

/**
 * The running writer A/B cohorts, which an armed PR's writing sessions record. Each cohort enrolls one size so
 * resized PRs and smaller iterates still resolve unambiguously to their original enrollment entry; empty while no A/B
 * runs.
 */
export const COHORTS: readonly WriterCohort[] = [
	{
		cohort: "m-writer-effort",
		size: "M",
		shareB: 128,
		arms: { A: WRITERS.M[0]!, B: opus("medium") },
	},
	{
		cohort: "l-neon-writer",
		size: "L",
		shareB: 64,
		arms: { A: WRITERS.L[0]!, B: neon("high") },
	},
	{
		cohort: "xl-neon-writer",
		size: "XL",
		shareB: 64,
		arms: { A: WRITERS.XL[0]!, B: neon("high") },
	},
];

/**
 * Writer A/B `arm`'s entry in `cohort`, at the cohort's enrollment size whatever size an iterate runs at, or why it
 * has none: an iterate on a PR an earlier arm wrote runs its size's first entry that can run.
 */
export function armEntry(arm: Arm, cohort: string): Model | string {
	const found = COHORTS.find((each) => each.cohort === cohort);
	if (found) return found.arms[arm];
	const running =
		COHORTS.length === 0
			? "no writer A/B is running"
			: `the writer A/B runs ${COHORTS.map((each) => each.cohort).join(", ")}`;
	return `cohort ${cohort} has ended, ${running}; an iterate on a PR an earlier arm wrote runs its size's first entry that can run`;
}

/** Whether two entries run the same harness, model, and effort. */
export const sameEntry = (a: Model, b: Model): boolean =>
	a.harness === b.harness && a.model === b.model && a.effort === b.effort;

/**
 * Deterministic writer A/B arm draw for `path`: a 50/50 cohort (`shareB === 128`) keeps the parity bit of
 * `sha256(path)[0]`, and any other split draws arm B when `sha256(path)[0] < shareB` (e.g. 64 for 25%).
 */
const drawArm = (path: string, shareB: number): Arm => {
	const byte = createHash("sha256").update(path).digest()[0]!;
	return shareB === 128 ? ARM_NAMES[byte & 1]! : byte < shareB ? "B" : "A";
};

/**
 * The share of ready `code` quests, in 256ths, that run pre-start `quest advise --quest <path>` before implementation:
 * 75% on `L`/`XL` (keeping a 25% control arm) and 25% on `M` (A/B while measuring whether M earns its call); 0% on
 * `XS`/`S` and `advice` quests.
 */
const PLAN_ADVICE_SHARE: Partial<Record<Size, number>> = {
	M: 64,
	L: 192,
	XL: 192,
};

/**
 * Whether quest `path` of `sized` and `role` draws pre-start `quest advise --quest <path>` before starting work,
 * hashed independently of writer A/B cohorts via `"plan-advice:<path>"`.
 */
export function preStartAdvice(path: string, sized: Size, role: QuestRole): boolean {
	if (role !== "code") return false;
	const share = PLAN_ADVICE_SHARE[sized];
	if (share === undefined) return false;
	const byte = createHash("sha256").update(`plan-advice:${path}`).digest()[0]!;
	return byte < share;
}

/**
 * The models that start quest `doc`, ranked, its model role, its writer A/B arm and cohort, and whether it draws
 * pre-start `quest advise --quest <path>`. An `advice` quest (explicit `## Role` naming `advice`)
 * runs `ADVICE[size]` and stays out of any code writer or pre-start advice A/B. Otherwise a quest whose size runs a
 * writer A/B arm starts on the arm's entry (hashed from its path), then the size's list without it.
 */
export function questWriters(doc: Doc): {
	role: QuestRole;
	arm: Arm | null;
	cohort: string | null;
	models: readonly Model[];
	advise: boolean;
} {
	const sized = size(doc);
	// `quest check` requires a size of every quest that is not an epic, and only those can be ready.
	if (sized === null) throw new Error(`${doc.path} has no size`);
	const role = questRole(doc);
	const advise = preStartAdvice(doc.path, sized, role);
	if (role === "advice") return { role, arm: null, cohort: null, models: ADVICE[sized].models, advise };
	const cohort = COHORTS.find((each) => each.size === sized);
	if (!cohort) return { role, arm: null, cohort: null, models: WRITERS[sized], advise };
	const arm = drawArm(doc.path, cohort.shareB);
	const entry = cohort.arms[arm];
	return {
		role,
		arm,
		cohort: cohort.cohort,
		models: [entry, ...WRITERS[sized].filter((e) => !sameEntry(e, entry))],
		advise,
	};
}
