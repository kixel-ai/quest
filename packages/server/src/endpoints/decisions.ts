import { type DecisionUpload, parseDecisions } from "@kixel-ai/quest-core/decisions";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Ingest } from "../endpoint";
import { instant, type Rows, u16, u32, u64 } from "../rows";

export const { path } = INGEST.decisions;
export const admission = "push-access" as const;
export const rateLimit = "none" as const;

export const parse = (body: unknown) => parseDecisions(body);

export const ingest: Ingest = (body) => {
	const upload = parse(body);
	return { rows: decisions(upload), admit: upload };
};

/** A decision post's decisions. */
function decisions(upload: DecisionUpload): Rows {
	return {
		decisions: upload.decisions.map((d) => ({
			repository: d.repository,
			number: d.number === null ? null : u32(d.number, "a decision's number"),
			harness: d.actor.harness,
			session: d.session,
			surfaced: d.surfaced,
			ordinal: u16(d.index, "a decision's index"),
			at: instant(d.at, "a decision's time"),
			title: d.title,
			role: d.actor.role,
			model: d.actor.model,
			effort: d.actor.effort,
			arm: d.actor.arm,
			cohort: d.actor.cohort,
			category: d.category,
			recommended: d.recommended,
			picked: d.picked,
			answer: d.answer,
			prompts: u32(d.load.prompts, "the load's prompts"),
			waiting: u32(d.load.waiting, "the load's waiting items"),
			answer_ms: d.load.answerMs === null ? null : u64(d.load.answerMs, "the load's answer time"),
			dialog_id: d.dialogId ?? null,
			rules_version: d.rulesVersion,
		})),
	};
}
