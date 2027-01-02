// The models a PR's iterates run, keeping its running writer A/B arm for attribution.

import type { QuestRole, Size } from "@kixel-ai/quest-core/doc";
import type { Arm } from "@kixel-ai/quest-core/record";
import type { PullWriterState } from "@kixel-ai/quest-protocol/pr-state";
import { armEntry, ladders, type Model } from "../review/models";

/**
 * The ranked models an iterate of `size` runs on a PR `writer` wrote: the advice ladder for `advice`-role quests
 * (never enrolled in a writer A/B), else the size's `writers` ladder (Opus 5.6 first by default), carrying the PR's
 * writer A/B `arm` and `cohort` for attribution while that cohort runs and this host draws writer A/Bs.
 */
export function iterateWriters(
	size: Size,
	writer: Pick<PullWriterState, "arm" | "cohort"> | null,
	role: QuestRole = "code",
): { arm: Arm | null; cohort: string | null; models: readonly Model[] } {
	const { advice, draws, writers } = ladders();
	if (role === "advice") return { arm: null, cohort: null, models: advice[size] };
	return codeIterate(writers[size], writer, draws.writer);
}

/** Attribute a code iterate to the PR's active arm only on a participating host. */
export function codeIterate(
	models: readonly Model[],
	writer: Pick<PullWriterState, "arm" | "cohort"> | null,
	drawsWriter: boolean,
) {
	const { arm = null, cohort = null } = writer ?? {};
	if (!drawsWriter || !arm || !cohort || typeof armEntry(arm, cohort) === "string")
		return { arm: null, cohort: null, models };
	return { arm, cohort, models };
}
