// The writer A/B arm a PR's iterates run on, as Kixel Quest records its writing sessions.

import type { QuestRole, Size } from "@kixel-ai/quest-core/doc";
import type { Arm } from "@kixel-ai/quest-core/record";
import type { PullWriterState } from "@kixel-ai/quest-protocol/pr-state";
import { armEntry, ladders, type Model, sameEntry } from "../review/models";

/**
 * The ranked models an iterate of `size` runs on a PR `writer` wrote: the advice ladder for `advice`-role quests
 * (never enrolled in a writer A/B), else its writer A/B arm's entry first while its cohort runs and this host draws it,
 * then the size's list without it.
 */
export function iterateWriters(
	size: Size,
	writer: Pick<PullWriterState, "arm" | "cohort"> | null,
	role: QuestRole = "code",
): { arm: Arm | null; cohort: string | null; models: readonly Model[] } {
	const { advice, draws, writers } = ladders();
	if (role === "advice") return { arm: null, cohort: null, models: advice[size] };
	const { arm = null, cohort = null } = writer ?? {};
	const entry = !draws.writer || arm === null || cohort === null ? null : armEntry(arm, cohort);
	if (entry === null || typeof entry === "string") return { arm: null, cohort: null, models: writers[size] };
	return { arm, cohort, models: [entry, ...writers[size].filter((each) => !sameEntry(each, entry))] };
}
