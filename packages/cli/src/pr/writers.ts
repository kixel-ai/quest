// A PR's writers as Kixel Quest records them: the implementing and iterating sessions' spend on it, which iterates
// route on.

import type { Size } from "@kixel-ai/quest-core/doc";
import { ARMS, type Arm } from "@kixel-ai/quest-core/record";
import type { PullRef, PullWriterState } from "@kixel-ai/quest-protocol/pr-state";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { armEntry, type Model, model, sameEntry, WRITERS } from "../review/models";
import { canonicalModel } from "../telemetry/models-record";
import { type PrStateDependencies, prState } from "../telemetry/pr-state";

/** The PR's writers: every model its writing sessions spent on, and the A/B arm its first armed session ran. */
interface PullWriters {
	/** Canonical model names, the most spent on first. */
	models: string[];
	arm: Arm | null;
	cohort: string | null;
}

/** The writers `state` names, a model's spellings counted together, or null when it names no model or arm. */
export function pullWriters({ models, arm, cohort }: PullWriterState): PullWriters | null {
	if (models.length === 0 && arm === null) return null;
	const cost = new Map<string, number>();
	for (const spent of models) {
		const model = canonicalModel(spent.model);
		cost.set(model, (cost.get(model) ?? 0) + spent.cost);
	}
	return { models: [...cost].sort((a, b) => b[1] - a[1]).map(([model]) => model), arm, cohort };
}

/** `pull`'s writers, as Kixel Quest records its writing sessions, or null when it records none. */
export async function readPullWriters(pull: PullRef, deps: PrStateDependencies): Promise<PullWriters | null> {
	return pullWriters((await prState({ pulls: [pull] }, deps)).writers[0]!);
}

/** What `quest writer --json` prints. */
export const iterateOutput = s.object({
	...model.shape,
	arm: s.nullable(s.enum(ARMS)),
	cohort: s.nullable(s.string()),
});

/** The entry an iterate runs, and the writer A/B arm and cohort it records. */
type IterateEntry = Infer<typeof iterateOutput>;

/**
 * The entry an iterate runs on a PR `writer` wrote: its writer A/B arm's entry while its cohort runs
 * ({@link armEntry}), whatever size the iterate runs at. Fails otherwise, so the coordinator runs the size's first
 * entry that can run.
 */
export function iterateEntry(writer: Pick<PullWriters, "arm" | "cohort">): IterateEntry {
	if (writer.arm === null || writer.cohort === null) throw new Error("the PR's writers ran no writer A/B arm");
	const entry = armEntry(writer.arm, writer.cohort);
	if (typeof entry === "string") throw new Error(entry);
	return { ...entry, arm: writer.arm, cohort: writer.cohort };
}

/**
 * The ranked models an iterate of `size` runs on a PR `writer` wrote: its writer A/B arm's entry first while its cohort
 * runs, then the size's list without it.
 */
export function iterateWriters(
	size: Size,
	writer: Pick<PullWriters, "arm" | "cohort"> | null,
): { arm: Arm | null; cohort: string | null; models: readonly Model[] } {
	const { arm = null, cohort = null } = writer ?? {};
	const entry = arm === null || cohort === null ? null : armEntry(arm, cohort);
	if (entry === null || typeof entry === "string") return { arm: null, cohort: null, models: WRITERS[size] };
	return { arm, cohort, models: [entry, ...WRITERS[size].filter((each) => !sameEntry(each, entry))] };
}
