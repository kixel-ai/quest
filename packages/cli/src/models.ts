// The harnesses, models, and efforts `quest` runs for each role and size, the same for
// every repository; a repository's AGENTS.md may override them in prose, which
// the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each milestone.
import { REVIEW_ASTRA_EFFORT, REVIEW_SHIFT, WRITER_EXPERIMENTS, drawExperiment } from "@kixel-ai/quest-core";
import { type Doc, SIZES, type Size, type QuestRole, questRole, size } from "@kixel-ai/quest-core";
import type { HarnessName, ReviewHarness } from "./harness";

/** The ranked model lists `quest` ships: `code` writers, `review` seats, and `advice` (advisors and planning). */
export const MODEL_ROLES = ["code", "review", "advice"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

/** One harness running one model at one effort. */
export interface Model {
	harness: HarnessName;
	model: string;
	effort: string;
}

/** One reviewing CLI running one model at one effort. */
export interface ReviewModel extends Model {
	harness: ReviewHarness;
}

/** The size of a PR with neither a quest nor `--size`. */
export const DEFAULT_SIZE: Size = "M";

const opus = (effort: string): ReviewModel => ({ harness: "claude", model: "claude-opus-5-5", effort });
const fable = (effort: string): ReviewModel => ({ harness: "claude", model: "claude-fable-5-2", effort });
const neon = (effort: string): ReviewModel => ({ harness: "agy", model: "gemini-4-neon", effort });
const astra = (effort: string): ReviewModel => ({ harness: "codex", model: "gpt-6.3-astra", effort });

/**
 * Astra leads every code size: on XS and S it averages fewer review rounds and round-1 findings than Opus while
 * drawing from the larger OpenAI quota pool, and on M and up its edge grows further. Opus and then Neon cover outages
 * and usage limits. XS shares S's ladder since XS is <3% of writer spend, and no size runs Opus at low, which misses
 * too much.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [astra("medium"), opus("medium"), neon("medium")],
	S: [astra("medium"), opus("medium"), neon("medium")],
	M: [astra("medium"), opus("high"), neon("high")],
	L: [astra("high"), opus("xhigh"), neon("high")],
	XL: [astra("xhigh"), opus("xhigh"), neon("high")],
};

/**
 * Whether model `reviewer` is too weak to review what model `writer` wrote: only Sonnet is, of any other model's
 * work. A model may review its own work, in a session of its own.
 */
export const weaker = (reviewer: string, writer: string): boolean =>
	reviewer !== writer && reviewer === "claude-sonnet-5-5";

/** Whether some writer's model can make `model` {@link weaker}; without one, no writer's record can avoid it. */
export const outrankable = (model: string): boolean => weaker(model, "");

/**
 * Whether an entry runs model `model` or a {@link weaker} one, as `--exclude-model` avoids. `model` is a listed
 * model's ID, so callers pass a record's or flag's spelling through `canonicalModel` first.
 */
export const unfit =
	(model: string) =>
	(entry: Model): boolean =>
		entry.model === model || weaker(entry.model, model);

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
 * The review ladder: every level seats two reviewers of different families, Codex and Claude first, with Antigravity
 * Neon third as a backup when either primary seat cannot run (missing, logged out, or at its usage limit); fewer than
 * two runnable models is still an outage. M upgrades the cheaper Opus seat to `high` (`xhigh` `/code-review` runs
 * burned disproportionate quota), Astra stays one rung leaner on S/L/XL where `high`/`xhigh` reviews cost 5–10× Opus
 * per subscription dollar without cutting escapes, and Neon backup stays at `medium` where `high` burned 10–15× Opus
 * with ~20% escapes. Most of Sonnet's findings were refuted, so it never reviews.
 */
export const REVIEWS: Record<Size, Ladder<ReviewModel>> = {
	XS: { seats: 2, models: [astra("low"), opus("medium"), neon("medium")] },
	S: { seats: 2, models: [astra("low"), opus("medium"), neon("medium")] },
	M: { seats: 2, models: [astra("medium"), opus("high"), neon("medium")] },
	L: { seats: 2, models: [astra("medium"), opus("high"), neon("medium")] },
	XL: { seats: 2, models: [astra("high"), opus("high"), neon("medium")] },
};

/** Prior higher Astra review efforts kept as the 25% control arm of `REVIEW_ASTRA_EFFORT` and advertised to reviewer hosts. */
export const CONTROL_REVIEW_ASTRA: Partial<Record<Size, ReviewModel>> = {
	S: astra("medium"),
	L: astra("high"),
	XL: astra("xhigh"),
};

/** Apply the Astra effort A/B to the effective ladder before ranking and choosing seats. */
export function reviewLadder(level: Size, key?: string) {
	const ladder = REVIEWS[level];
	const astraArm =
		key && REVIEW_ASTRA_EFFORT.sizes.includes(level) ? drawExperiment(REVIEW_ASTRA_EFFORT, key) : undefined;
	const control = CONTROL_REVIEW_ASTRA[level];
	if (astraArm !== "A" || !control) return { ladder, astraArm };
	const models = ladder.models.map((entry) => (entry.harness === "codex" ? control : entry));
	return { ladder: { ...ladder, models }, astraArm };
}

/** How many rungs a PR's review moves from its nominal level, to measure the rung below it. */
export type Shift = -1 | 0 | 1;

/** Draw once per PR across rounds and hosts. */
export function reviewShift(key: string) {
	const arm = drawExperiment(REVIEW_SHIFT, key);
	return { key, arm, shift: ({ down: -1, nominal: 0 } as const)[arm] };
}

/** `level` moved `shift` rungs, held within XS..XL. */
export const shifted = (level: Size, shift: Shift): Size =>
	SIZES[Math.min(Math.max(SIZES.indexOf(level) + shift, 0), SIZES.length - 1)]!;

/** The first of `ladder`'s models `runs` allows, in priority order, up to its seats; fewer when too few can run. */
export const fill = <T extends Model>(ladder: Ladder<T>, runs: (entry: T) => boolean): T[] =>
	ladder.models.filter(runs).slice(0, ladder.seats);

/** One side of the writer A/B: A runs the size's own first writer, B the alternative. */
export type Arm = "A" | "B";
export const ARM_NAMES: readonly Arm[] = ["A", "B"];

const SMALL: Ladder = { seats: 1, models: [neon("medium"), fable("medium")] };
const LARGE: Ladder = { seats: 1, models: [neon("high"), fable("high")] };

/**
 * The advice ladder: the ranked models for `quest advise`, thinking/planning quests, and the review tiebreaker that
 * rules on a finding one seat holds and the other refutes, so the first that can run answers, past any not installed,
 * logged out, at its usage limit, or unable to run sandboxed on this host.
 * Neon then Fable, never Astra (whose tiebreaker rulings showed strong self-preference); both raise effort at M, where
 * mistakes cost more.
 * A tiebreak neither can run is an outage, so no disputed finding goes unruled.
 */
export const ADVICE: Record<Size, Ladder> = {
	XS: SMALL,
	S: SMALL,
	M: LARGE,
	L: LARGE,
	XL: LARGE,
};

type Writer = (typeof WRITER_EXPERIMENTS)[number];

/** The CLI entries for each enrolled arm, independent of the current iterate size. */
export const WRITER_MODELS = {
	"xs-astra-effort": { A: WRITERS.XS[0]!, B: astra("low") },
	"l-astra-medium-75": { A: WRITERS.L[0]!, B: astra("medium") },
	"xl-astra-high-75": { A: WRITERS.XL[0]!, B: astra("high") },
} satisfies { [E in Writer as E["id"]]: Record<E["arms"][number]["arm"], Model> };

/**
 * Writer A/B `arm`'s entry in `cohort`, at the cohort's enrollment size whatever size an iterate runs at, or why it
 * has none: an iterate on a PR an earlier arm wrote runs its size's first entry that can run.
 */
export function armEntry(arm: Arm, cohort: string): Model | string {
	const found = WRITER_EXPERIMENTS.find((each) => each.id === cohort);
	if (found) return WRITER_MODELS[found.id][arm];
	const running =
		WRITER_EXPERIMENTS.length === 0
			? "no writer A/B is running"
			: `the writer A/B runs ${WRITER_EXPERIMENTS.map((each) => each.id).join(", ")}`;
	return `cohort ${cohort} has ended, ${running}; an iterate on a PR an earlier arm wrote runs its size's first entry that can run`;
}

/** Whether two entries run the same harness, model, and effort. */
export const sameEntry = (a: Model, b: Model): boolean =>
	a.harness === b.harness && a.model === b.model && a.effort === b.effort;

/**
 * The models that start quest `doc`, ranked, its model role, and its writer A/B arm and cohort. An `advice` quest
 * (explicit `## Role` naming `advice`) runs `ADVICE[size]` and stays out of any code writer A/B. Otherwise a quest
 * whose size runs a writer A/B arm starts on the arm's entry (hashed from its path), then the size's list without it.
 */
export function questWriters(doc: Doc): {
	role: QuestRole;
	arm: Arm | null;
	cohort: string | null;
	models: readonly Model[];
} {
	const sized = size(doc);
	// `quest check` requires a size of every quest that is not an epic, and only those can be ready.
	if (sized === null) throw new Error(`${doc.path} has no size`);
	const role = questRole(doc);
	if (role === "advice") return { role, arm: null, cohort: null, models: ADVICE[sized].models };
	const cohort = WRITER_EXPERIMENTS.find((each) => each.sizes[0] === sized);
	if (!cohort) return { role, arm: null, cohort: null, models: WRITERS[sized] };
	const arm = drawExperiment(cohort, doc.path);
	const entry = WRITER_MODELS[cohort.id][arm];
	return {
		role,
		arm,
		cohort: cohort.id,
		models: [entry, ...WRITERS[sized].filter((e) => !sameEntry(e, entry))],
	};
}
