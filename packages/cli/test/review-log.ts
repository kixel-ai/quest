// The records a saved review log is made of.

import type { Size } from "@kixel-ai/quest-core/doc";
import type { RoundRecord } from "../src/review/reducer";
import type { Round, SeatId } from "../src/review/types";

export const pick = { reviewer: "claude" } as const;
export const second = { reviewer: "codex", seat: "second" } as const;
export const pull = { repository: "o/r", number: 11 };
export const given = { instructions: "i", rules: null, body: null };

export type Finished = Extract<RoundRecord, { kind: "round" }>;

export function finish(at: number, seat: SeatId, level: Size, fields: Partial<Round> = {}): Finished {
	return {
		kind: "round",
		at,
		started: at - 1,
		given,
		level,
		pull,
		alone: false,
		mergeBase: "base",
		round: {
			...seat,
			model: "model",
			effort: "high",
			head: "head",
			branch: "topic",
			base: { ref: "main", sha: "base" },
			size: level,
			sizeFrom: "--size",
			score: 6,
			rationale: "Checked.",
			recommendation: null,
			round: 1,
			session: `${seat.reviewer}-${at}`,
			findings: [],
			notes: [],
			usage: [],
			unchanged: false,
			earlier: null,
			...fields,
		},
	};
}
