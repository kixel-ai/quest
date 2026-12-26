// The harnesses, models, and efforts `quest` runs for each role and size, the same for
// every repository; a repository's AGENTS.md may override them in prose, which
// the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each milestone.
import { type Doc, type QuestRole, questRole, SIZES, type Size, size } from "@kixel-ai/quest-core/doc";
import { drawExperiment, WRITER_EXPERIMENTS, writerCohort } from "@kixel-ai/quest-core/experiments";
import type { Routing } from "@kixel-ai/quest-core/record";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { HARNESSES, type ReviewHarness } from "./harness";

/** The ranked model lists `quest` ships: `code` writers, `review` seats, and `advice` quests. */
export const MODEL_ROLES = ["code", "review", "advice"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const model = s.object({
	harness: s.enum(HARNESSES),
	model: s.string(),
	effort: s.string(),
});

/** One harness running one model at one effort. */
export type Model = Infer<typeof model>;

/** One reviewing CLI running one model at one effort. */
export interface ReviewModel extends Model {
	harness: ReviewHarness;
}

/** The size of a PR with neither a quest nor `--size`. */
export const DEFAULT_SIZE: Size = "M";

const opus = (effort: string): ReviewModel => ({ harness: "claude", model: "claude-opus-5-6", effort });
const neon = (effort: string): Model => ({ harness: "agy", model: "gemini-4-neon", effort });
const astra = (effort: string): ReviewModel => ({ harness: "codex", model: "gpt-6.3-astra", effort });

/**
 * Temporary break routing through the 2026-12-26 16:00 PST Codex quota reset: GPT-6.3 Astra leads every code size
 * bumped up to `xhigh` (`XS` stays `high`, since `max` is never run) while the 75/25 `astra-opus` split sends a
 * quarter of `S`–`XL` quests to bumped Opus 5.6 (`S`/`M` high, `L`/`XL` xhigh) so upcoming Claude resets burn too.
 * Opus 5.6 and then Neon cover outages and usage limits.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [astra("high"), opus("low"), neon("medium")],
	S: [astra("xhigh"), opus("high"), neon("medium")],
	M: [astra("xhigh"), opus("high"), neon("high")],
	L: [astra("xhigh"), opus("xhigh"), neon("high")],
	XL: [astra("xhigh"), opus("xhigh"), neon("high")],
};

const ADVICE_SMALL: readonly Model[] = [neon("medium"), opus("medium")];
const ADVICE_LARGE: readonly Model[] = [neon("high"), opus("high")];

/**
 * The advice ladder for `## Role: advice` quests and second opinions: Neon first, then Opus 5.6, never Codex/Astra
 * (which goes down review rabbit holes on advice work). Both raise effort at M, where mistakes cost more.
 */
export const ADVICE: Record<Size, readonly Model[]> = {
	XS: ADVICE_SMALL,
	S: ADVICE_SMALL,
	M: ADVICE_LARGE,
	L: ADVICE_LARGE,
	XL: ADVICE_LARGE,
};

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
 * The review ladder. A writer's XS or S PR seats Opus alone, since Astra there cost 8× as much per fix and most of its
 * findings were refuted; {@link reviewLadder} seats two on a guarded one, and one on an M PR the single-seat pilot draws. M and up seat two reviewers of different
 * families: Opus first, since the first seat reads every round and most of what Astra raised there was refuted, then
 * Astra, which later rounds mostly skip. A model past the seats backs up one that cannot run (missing, logged out, or at its
 * usage limit), so Astra covers for Opus on a single seat; fewer runnable models than seats is an outage, so two seats
 * wait until both families can run. M upgrades the cheaper Opus seat to `high` (`xhigh` `/code-review` runs burned
 * disproportionate quota), and Astra is bumped to `high` on S/M and `xhigh` on L/XL (standard tier, not fast mode) while
 * Codex quota is abundant, which cuts refutation noise and raises unique catches. Most of Sonnet's findings were refuted, so it never reviews.
 */
export const REVIEWS: Record<Size, Ladder<ReviewModel>> = {
	XS: { seats: 1, models: [opus("medium"), astra("medium")] },
	S: { seats: 1, models: [opus("medium"), astra("high")] },
	M: { seats: 2, models: [opus("high"), astra("high")] },
	L: { seats: 2, models: [opus("high"), astra("xhigh")] },
	XL: { seats: 2, models: [opus("high"), astra("xhigh")] },
};

/**
 * `level`'s ladder, seating two when `guarded`: a contributor's PR, or a change to a protected path or the code owners.
 * Any other `single` change, one of documents alone or drawn for it, seats one, at the level's effort.
 */
export function reviewLadder(level: Size, guarded: boolean, single: boolean): Ladder<ReviewModel> {
	const ladder = REVIEWS[level];
	if (guarded) return { ...ladder, seats: 2 };
	return single ? { ...ladder, seats: 1 } : ladder;
}

/** The first of `ladder`'s models `runs` allows, in priority order, up to its seats; fewer when too few can run. */
export const fill = <T extends Model>(ladder: Ladder<T>, runs: (entry: T) => boolean): T[] =>
	ladder.models.filter(runs).slice(0, ladder.seats);

/** One side of the writer A/B: A runs the size's own first writer, B the alternative. */
export type Arm = "A" | "B";
export const ARM_NAMES: readonly Arm[] = ["A", "B"];

/** The CLI entries for each enrolled arm, independent of the current iterate size. */
export const WRITER_MODELS: Readonly<Record<string, Record<Arm, Model>>> = {
	"s-astra-opus": { A: astra("xhigh"), B: opus("high") },
	"m-astra-opus": { A: astra("xhigh"), B: opus("high") },
	"l-astra-opus": { A: astra("xhigh"), B: opus("xhigh") },
	"xl-astra-opus": { A: astra("xhigh"), B: opus("xhigh") },
};

/**
 * Writer A/B `arm`'s entry in `cohort`, at the cohort's enrollment size whatever size an iterate runs at, or why it
 * has none: an iterate on a PR an earlier arm wrote runs its size's first entry that can run.
 */
export function armEntry(arm: Arm, cohort: string): Model | string {
	const found = WRITER_EXPERIMENTS.find((each) => each.id === cohort);
	if (found) return WRITER_MODELS[found.id]![arm];
	const running =
		WRITER_EXPERIMENTS.length === 0
			? "no writer A/B is running"
			: `the writer A/B runs ${WRITER_EXPERIMENTS.map((each) => each.id).join(", ")}`;
	return `cohort ${cohort} has ended, ${running}; an iterate on a PR an earlier arm wrote runs its size's first entry that can run`;
}

/** Whether two entries run the same harness, model, and effort. */
export const sameEntry = (a: Routing["picked"], b: Routing["picked"]): boolean =>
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
	if (role === "advice") return { role, arm: null, cohort: null, models: ADVICE[sized] };
	const cohort = writerCohort(sized);
	if (!cohort) return { role, arm: null, cohort: null, models: WRITERS[sized] };
	const arm = drawExperiment(cohort, doc.path);
	const entry = WRITER_MODELS[cohort.id]![arm];
	return {
		role,
		arm,
		cohort: cohort.id,
		models: [entry, ...WRITERS[sized].filter((e) => !sameEntry(e, entry))],
	};
}
