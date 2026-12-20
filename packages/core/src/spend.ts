// Per-size PR API spend caps and maintainer override parsing, shared by the CLI and visibility server.
import type { Size } from "./doc";
import { recordedSize } from "./review";

/**
 * Default non-coordinator API spend cap (USD) per PR size, grounded in the 14-day ClickHouse p95–p98 distribution.
 * Crossing the cap halts automated review/iterate loops until the maintainer grants permission to continue.
 */
export const PR_SPEND_CAP: Record<Size, number> = {
	XS: 15,
	S: 25,
	M: 60,
	L: 100,
	XL: 150,
};

/** Fallback spend cap (USD) for an unsized PR. */
export const DEFAULT_PR_SPEND_CAP = PR_SPEND_CAP.M;

/** Maximum explicit spend cap (USD) accepted from a maintainer decision comment. */
const MAX_SPEND_CAP = 10_000;

/** The base non-coordinator spend cap (USD) for `size`, defaulting to {@link DEFAULT_PR_SPEND_CAP}. */
export function prSpendCap(size: Size | null | undefined): number {
	return size == null ? DEFAULT_PR_SPEND_CAP : PR_SPEND_CAP[size];
}

/** A PR's recorded non-coordinator spend against its effective cap. */
export interface SpendStatus {
	/** Non-coordinator lifetime API spend (USD) recorded on this PR. */
	usd: number;
	/** Effective spend cap (USD) from PR size plus any maintainer approvals. */
	cap: number;
	/** PR size from its body's `## Models`, or null when unsized (defaults to M). */
	size: Size | null;
	/** Whether `usd >= cap`. */
	exceeded: boolean;
}

// Standalone top-level PR comment directives (not `Maintainer decision`, so they never create a landing-holding
// decision signal). Same opening-markup allowance as `TAKEOVER` in `github/signals.ts`, rejecting 4-space indented
// code examples, blockquotes, code fences, and leading prose.
const SPEND_APPROVED_PREFIX = "^ {0,3}(?![ \\t])[^A-Za-z>`~\\n]*Spend approved\\b[*_ \\t]*:?[*_ \\t]*";
const CONTINUE_SPEND = new RegExp(`${SPEND_APPROVED_PREFIX}continue[*_ \\t]*$`, "i");
const EXPLICIT_CAP = new RegExp(`${SPEND_APPROVED_PREFIX}\\$?(\\d+(?:\\.\\d{1,2})?)[*_ \\t]*$`, "i");

/**
 * Effective spend cap (USD) starting from `baseCap`, applying raw verified write-access top-level PR conversation
 * comment bodies in chronological order. Only an affirmative first non-empty line counts (explanations may follow on
 * later lines):
 * - `Spend approved: continue` grants one additional tranche (`+baseCap`).
 * - `Spend approved: $200` raises the cap to `max(cap, amount)`.
 */
export function effectiveSpendCap(baseCap: number, verifiedBodies: readonly string[]): number {
	let cap = baseCap;
	for (const body of verifiedBodies) {
		const firstLine = body.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
		if (CONTINUE_SPEND.test(firstLine)) {
			cap += baseCap;
			continue;
		}
		const explicit = EXPLICIT_CAP.exec(firstLine);
		if (explicit) {
			const amount = Number(explicit[1]);
			if (Number.isFinite(amount) && amount > cap && amount <= MAX_SPEND_CAP) cap = amount;
		}
	}
	return Math.round(cap * 100) / 100;
}

/**
 * Shared PR spend status computation for both `quest status` and `quest review`, deriving the base cap strictly from
 * the PR body's `recordedSize` (with `M` fallback) and verified write-access comments.
 */
export function spendStatus(usd: number, body: string, verifiedBodies: readonly string[]): SpendStatus {
	const size = recordedSize(body);
	const cap = effectiveSpendCap(prSpendCap(size), verifiedBodies);
	const rounded = Math.round(Math.max(0, usd) * 100) / 100;
	return { usd: rounded, cap, size, exceeded: rounded >= cap };
}
