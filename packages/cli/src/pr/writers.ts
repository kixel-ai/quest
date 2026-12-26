// The writer A/B arm a PR's iterates run on, as Kixel Quest records its writing sessions.

import type { QuestRole, Size } from "@kixel-ai/quest-core/doc";
import type { Arm } from "@kixel-ai/quest-core/record";
import type { PullWriterState } from "@kixel-ai/quest-protocol/pr-state";
import { ADVICE, armEntry, type Model, sameEntry, WRITERS } from "../review/models";

/**
 * The ranked models an iterate of `size` runs on a PR `writer` wrote: `ADVICE[size]` for `advice`-role quests
 * (never Codex/Astra and never enrolled in a writer A/B), else its writer A/B arm's entry first while its cohort runs,
 * then the size's list without it.
 */
export function iterateWriters(
	size: Size,
	writer: Pick<PullWriterState, "arm" | "cohort"> | null,
	role: QuestRole = "code",
): { arm: Arm | null; cohort: string | null; models: readonly Model[] } {
	if (role === "advice") return { arm: null, cohort: null, models: ADVICE[size] };
	const { arm = null, cohort = null } = writer ?? {};
	const entry = arm === null || cohort === null ? null : armEntry(arm, cohort);
	if (entry === null || typeof entry === "string") return { arm: null, cohort: null, models: WRITERS[size] };
	return { arm, cohort, models: [entry, ...WRITERS[size].filter((each) => !sameEntry(each, entry))] };
}
