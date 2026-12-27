// The harnesses, models, and efforts `quest` runs for each role and size, the same for
// every repository: the built-in ladders under this host's models.json. A repository's
// AGENTS.md may override them in prose, which the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each milestone.
import { type Doc, type QuestRole, questRole, SIZES, type Size, size } from "@kixel-ai/quest-core/doc";
import { drawExperiment, type Experiment, WRITER_EXPERIMENTS, writerCohort } from "@kixel-ai/quest-core/experiments";
import type { Routing } from "@kixel-ai/quest-core/record";
import type { ReviewHarness } from "./harness";
import { type ModelsConfig, modelsFile, readModelsConfig } from "./models-config";
import type { Model } from "./roles";

export { type Model, model } from "./roles";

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
 * The built-in writer ladder. Opus 5.6 leads every size: it beats GPT-6.3 Astra on FrontierCode 2.0 and Terminal-Bench
 * 4.1 at half the list token price, with strong low and medium efforts on smaller tasks. Astra and then Neon cover
 * outages and usage limits. A host changes its own ladders in its models.json ({@link ladders}), such as to spend a
 * quota before it resets.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [opus("low"), astra("medium"), neon("medium")],
	S: [opus("medium"), astra("medium"), neon("medium")],
	M: [opus("medium"), astra("medium"), neon("high")],
	L: [opus("high"), astra("high"), neon("high")],
	XL: [opus("xhigh"), astra("xhigh"), neon("high")],
};

const ADVICE_SMALL: readonly Model[] = [neon("medium"), opus("medium")];
const ADVICE_LARGE: readonly Model[] = [neon("high"), opus("high")];

/**
 * The built-in advice ladder for `## Role: advice` quests and second opinions: Neon first, then Opus 5.6, never
 * Codex/Astra (which goes down review rabbit holes on advice work), though a host's models.json may name it. Both raise
 * effort at M, where mistakes cost more.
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
 * The built-in review ladder. A writer's XS or S PR seats Opus alone, since Astra there cost 8× as much per fix and most of its
 * findings were refuted; {@link reviewLadder} seats two on a guarded one, and one on an M PR the single-seat pilot draws. M and up seat two reviewers of different
 * families: Opus first, since the first seat reads every round and most of what Astra raised there was refuted, then
 * Astra, which later rounds mostly skip. A model past the seats backs up one that cannot run (missing, logged out, or at its
 * usage limit), so Astra covers for Opus on a single seat; fewer runnable models than seats is an outage, so two seats
 * wait until both families can run. M upgrades the cheaper Opus seat to `high` (`xhigh` `/code-review` runs burned
 * disproportionate quota), and Astra stays one rung leaner on L/XL, where `high`/`xhigh` reviews cost 5–10× Opus per
 * subscription dollar without cutting escapes. Most of Sonnet's findings were refuted, so it never reviews.
 */
export const REVIEWS: Record<Size, Ladder<ReviewModel>> = {
	XS: { seats: 1, models: [opus("medium"), astra("medium")] },
	S: { seats: 1, models: [opus("medium"), astra("medium")] },
	M: { seats: 2, models: [opus("high"), astra("medium")] },
	L: { seats: 2, models: [opus("high"), astra("medium")] },
	XL: { seats: 2, models: [opus("high"), astra("high")] },
};

/** The ladders this host runs, and which surfaces draw the built-in A/Bs. */
export interface Ladders {
	writers: Record<Size, readonly Model[]>;
	advice: Record<Size, readonly Model[]>;
	reviews: Record<Size, Ladder<ReviewModel>>;
	draws: Record<Experiment["surface"], boolean>;
}

/**
 * The built-in ladders with each size `config` names replaced. A surface with any ladder of its own draws no built-in
 * A/B, at any size, so the configured ladder always wins; nor does either with `experiments` false.
 */
export function resolveLadders({ writers = {}, advice = {}, reviews = {}, experiments = true }: ModelsConfig): Ladders {
	const draws = (own: object) => experiments && Object.keys(own).length === 0;
	return {
		writers: { ...WRITERS, ...writers },
		advice: { ...ADVICE, ...advice },
		reviews: { ...REVIEWS, ...reviews },
		draws: { writer: draws(writers), reviewer: draws(reviews) },
	};
}

const resolved = new Map<string, Ladders>();

/**
 * This host's ladders: the built-in ones under its models.json. A process reads the file once, so an edit during a long
 * review cannot seat its rounds from two ladders.
 */
export function ladders(): Ladders {
	const file = modelsFile(process.env);
	const held = resolved.get(file.path);
	if (held) return held;
	const read = resolveLadders(readModelsConfig(file));
	resolved.set(file.path, read);
	return read;
}

/**
 * `level`'s ladder, seating two when `guarded`: a contributor's PR, or a change to a protected path or the code owners.
 * Any other `single` change, one of documents alone or drawn for it, seats one, at the level's effort.
 */
export function reviewLadder(level: Size, guarded: boolean, single: boolean): Ladder<ReviewModel> {
	const ladder = ladders().reviews[level];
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
 * (explicit `## Role` naming `advice`) runs the advice ladder and stays out of any code writer A/B. Otherwise a quest
 * whose size runs a writer A/B arm starts on the arm's entry (hashed from its path), then the size's list without it,
 * unless this host draws none.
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
	const { advice, draws, writers } = ladders();
	if (role === "advice") return { role, arm: null, cohort: null, models: advice[sized] };
	const cohort = draws.writer ? writerCohort(sized) : undefined;
	if (!cohort) return { role, arm: null, cohort: null, models: writers[sized] };
	const arm = drawExperiment(cohort, doc.path);
	const entry = WRITER_MODELS[cohort.id]![arm];
	return {
		role,
		arm,
		cohort: cohort.id,
		models: [entry, ...writers[sized].filter((e) => !sameEntry(e, entry))],
	};
}
