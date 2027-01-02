// The harnesses, models, and efforts `quest` runs for each role and size, the same for
// every repository: the built-in ladders under this host's models.json. A repository's
// AGENTS.md may override them in prose, which the session following it passes as flags. The model check
// (quest/m1/model-check.md) audits these lists each month.
import { createHash } from "node:crypto";
import { type Doc, type QuestRole, questRole, SIZES, type Size, size } from "@kixel-ai/quest-core/doc";
import { drawExperiment, type Experiment, WRITER_EXPERIMENTS, writerCohort } from "@kixel-ai/quest-core/experiments";
import type { Routing } from "@kixel-ai/quest-core/record";
import { ingestPath, ingestTarget } from "../telemetry/tokens";
import { INGEST_TOKEN, INGEST_URL } from "../telemetry/variables";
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
const neon = (effort: string): ReviewModel => ({ harness: "agy", model: "gemini-4-neon", effort });
const astra = (effort: string): ReviewModel => ({ harness: "codex", model: "gpt-6.3-astra", effort });

/**
 * The built-in writer ladder. Opus 5.6 leads every size: it beats GPT-6.3 Astra on FrontierCode 2.0 and Terminal-Bench
 * 4.1 at half the list token price. Astra covers Claude outages and usage limits; Antigravity Neon is reserved for
 * advice and backup review, never code implementation. A host changes its own ladders in its models.json
 * ({@link ladders}), such as to spend a quota before it resets.
 */
export const WRITERS: Record<Size, readonly Model[]> = {
	XS: [opus("medium"), astra("medium")],
	S: [opus("high"), astra("high")],
	M: [opus("high"), astra("high")],
	L: [opus("high"), astra("high")],
	XL: [opus("high"), astra("high")],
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
 * can run: a plain priority order, so a model past the first `seats` runs only in place of one before it that cannot. Once a
 * backup takes Seat 2, later continuing rounds keep it seated until a fresh full audit is needed.
 */
export interface Ladder<T extends Model = Model> {
	seats: number;
	models: readonly T[];
}

/**
 * The built-in review ladder. Opus reviews an XS or S PR alone, and Astra joins it from M up (maintainer, 2026-12-27);
 * {@link reviewLadder} seats two on a guarded one. A model past the seats backs up one that cannot run (missing, logged
 * out, or at its usage limit), so Neon takes the second seat while Codex waits for its reset; fewer runnable models than
 * seats is an outage. S and up run Opus at `high` (with `xhigh` direct reviews piloted via `review-opus-xhigh` on
 * unguarded M–XL writer PRs), and Astra stays leaner than its writers on L/XL, where `high`/`xhigh` reviews cost
 * 5–10× Opus per subscription dollar without cutting escapes. Most of Sonnet's findings were refuted, so it never reviews.
 */
export const REVIEWS: Record<Size, Ladder<ReviewModel>> = {
	XS: { seats: 1, models: [opus("medium"), astra("medium"), neon("medium")] },
	S: { seats: 1, models: [opus("high"), astra("medium"), neon("medium")] },
	M: { seats: 2, models: [opus("high"), astra("medium"), neon("medium")] },
	L: { seats: 2, models: [opus("high"), astra("medium"), neon("high")] },
	XL: { seats: 2, models: [opus("high"), astra("high"), neon("high")] },
};

/** The ladders this host runs, and which surfaces draw the built-in A/Bs. */
export interface Ladders {
	writers: Record<Size, readonly Model[]>;
	advice: Record<Size, readonly Model[]>;
	reviews: Record<Size, Ladder<ReviewModel>>;
	/** The host's own split of a size's starts, ahead of its `writers`. No built-in size has one. */
	starts: NonNullable<ModelsConfig["writerStarts"]>;
	draws: Record<Experiment["surface"], boolean>;
}

/**
 * The built-in ladders with each size `config` names replaced. A surface with any ladder of its own draws no built-in
 * A/B at any size, and neither do writers with a start split. Otherwise the host opts in or out explicitly, defaulting
 * to whether `env` reports telemetry.
 */
function resolveLadders(
	{ writers = {}, writerStarts = {}, advice = {}, reviews = {}, experiments }: ModelsConfig,
	env: NodeJS.ProcessEnv,
): Ladders {
	experiments ??= ingestTarget(env) !== null;
	const draws = (own: object) => experiments && Object.keys(own).length === 0;
	return {
		writers: { ...WRITERS, ...writers },
		advice: { ...ADVICE, ...advice },
		reviews: { ...REVIEWS, ...reviews },
		starts: writerStarts,
		draws: { writer: draws({ ...writers, ...writerStarts }), reviewer: draws(reviews) },
	};
}

const resolved = new Map<string, Ladders>();

/**
 * The ladders `env` names, by its models.json and telemetry target. Each environment's files are read once per process, so
 * all rounds of a review agree.
 */
export function ladders(env: NodeJS.ProcessEnv = process.env): Ladders {
	const file = modelsFile(env);
	const key = JSON.stringify([file.path, file.named, ingestPath(env), env[INGEST_URL], env[INGEST_TOKEN]]);
	const held = resolved.get(key);
	if (held) return held;
	const read = resolveLadders(readModelsConfig(file), env);
	resolved.set(key, read);
	return read;
}

/**
 * `level`'s ladder among `reviews`, seating two when `guarded`: a contributor's PR, a change to a protected path or the code owners, or any PR
 * into a base whose `quest.toml` sets `[repo] review = "guarded"`.
 * Any other of documents alone (`docsOnly`) seats one, at the level's effort. `opusXhigh` raises Claude's `high`
 * effort to `xhigh` for the reviewer effort pilot on unguarded M–XL writer PRs.
 */
export function reviewLadder(
	reviews: Ladders["reviews"],
	level: Size,
	guarded: boolean,
	docsOnly: boolean,
	opusXhigh = false,
): Ladder<ReviewModel> {
	const base = reviews[level];
	const models = opusXhigh
		? base.models.map((each) =>
				each.harness === "claude" && each.effort === "high" ? { ...each, effort: "xhigh" } : each,
			)
		: base.models;
	const ladder = models === base.models ? base : { ...base, models };
	if (guarded) return { ...ladder, seats: 2 };
	return docsOnly ? { ...ladder, seats: 1 } : ladder;
}

/** The first of `ladder`'s models `runs` allows, in priority order, up to its seats; fewer when too few can run. */
export const fill = <T extends Model>(ladder: Ladder<T>, runs: (entry: T) => boolean): T[] =>
	ladder.models.filter(runs).slice(0, ladder.seats);

/** One side of the writer A/B: A starts on its size's first built-in writer, B on the alternative. */
export type Arm = "A" | "B";
export const ARM_NAMES: readonly Arm[] = ["A", "B"];

/**
 * The CLI entries for each enrolled writer A/B arm at start. A is always its size's first {@link WRITERS} entry: a split
 * that leads with another model to spend a quota belongs in a host's `writerStarts`, not here.
 */
export const WRITER_MODELS: Readonly<Record<string, Record<Arm, Model>>> = {};

/**
 * Writer A/B `arm`'s entry in `cohort`, at the cohort's enrollment size, or why it has none: an ended cohort carries
 * no arm.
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

/** The entry of `split` that starts the quest at `path`: the same one however often, and on every host with that split. */
function drawStart(split: NonNullable<Ladders["starts"][Size]>, path: string): Model {
	// Of 48 bits, a remainder by 100 favors no percent measurably.
	let at = createHash("sha256").update(`writer-starts:${path}`).digest().readUIntBE(0, 6) % 100;
	for (const { percent, ...entry } of split) {
		if (at < percent) return entry;
		at -= percent;
	}
	throw new Error("writerStarts percents total less than 100");
}

/**
 * The models that start quest `doc`, ranked, its model role, and its writer A/B arm and cohort. An `advice` quest
 * (explicit `## Role` naming `advice`) runs the advice ladder and stays out of any start split or code writer A/B.
 * Otherwise a quest starts on the entry its path hashes to, in this host's `writerStarts` for its size or else in the
 * arms of the writer A/B its size runs, then the size's list without it. It draws no arm when this host draws none or
 * `enroll` is false.
 */
export function questWriters(
	doc: Doc,
	enroll = true,
): {
	role: QuestRole;
	arm: Arm | null;
	cohort: string | null;
	models: readonly Model[];
} {
	const sized = size(doc);
	// `quest check` requires a size of every quest that is not an epic, and only those can be ready.
	if (sized === null) throw new Error(`${doc.path} has no size`);
	const role = questRole(doc);
	const { advice, draws, starts, writers } = ladders();
	if (role === "advice") return { role, arm: null, cohort: null, models: advice[sized] };
	return { role, ...startWriters(sized, doc.path, writers[sized], starts[sized], enroll && draws.writer) };
}

/** Resolve a code start against one host. An ad hoc dispatch without a quest path cannot draw a split or arm. */
export function startWriters(
	size: Size,
	path: string | null,
	writers: readonly Model[],
	split: Ladders["starts"][Size],
	enroll: boolean,
) {
	const led = (entry: Model) => [entry, ...writers.filter((each) => !sameEntry(each, entry))];
	if (path && split) return { arm: null, cohort: null, models: led(drawStart(split, path)) };
	const cohort = enroll && writerCohort(size);
	if (!path || !cohort) return { arm: null, cohort: null, models: writers };
	const arm = drawExperiment(cohort, path);
	return { arm, cohort: cohort.id, models: led(WRITER_MODELS[cohort.id]![arm]) };
}
