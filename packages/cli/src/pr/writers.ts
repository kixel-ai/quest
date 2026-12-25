// A PR's writers as Kixel Quest records them: the implementing and iterating sessions' spend on it, which iterates
// route on and reviews stay no weaker than.

import { ARMS, type Arm, type PullRef, type PullWriterState } from "@kixel-ai/quest-core";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { armEntry, model } from "../review/models";
import { latestModel, type TranscriptSession } from "../telemetry/implementer";
import { canonicalModel } from "../telemetry/models-record";
import { type PrStateDependencies, type PullState, prState } from "../telemetry/pr-state";

/** The PR's writers: every model its writing sessions spent on, and the A/B arm its first armed session ran. */
export interface PullWriters {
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
export type IterateEntry = Infer<typeof iterateOutput>;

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
 * The models of the writers a review stays no weaker than: the latest turn of the session running it, `turn`, read
 * from its transcript, since a writer reviewing in the turn that pushed its head has not sent its record yet; and every
 * model the PR's writers spent on, as Kixel Quest's `state` of it records them.
 */
export function knownWriters(
	state: PullState | null,
	turn: TranscriptSession | null,
	deps: { env: NodeJS.ProcessEnv; home: string },
): string[] {
	const latest = turn === null ? null : latestModel(turn, deps);
	const recorded = state === null ? null : pullWriters(state.writers);
	return [...(latest === null ? [] : [latest]), ...(recorded?.models ?? [])];
}
