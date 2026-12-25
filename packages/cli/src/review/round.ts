// One reviewer's round in a fresh session, with its retries and format repair.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ReviewFailure, ReviewLimitError, UnreviewedError } from "./errors";
import type { ReviewHarness } from "./harness";
import { REVIEWERS } from "./harnesses";
import type { Context, Reply, Turn } from "./harnesses/types";
import { type FullRound, repairPrompt, reportPrompt, reviewPrompt } from "./prompt";
import { type Cli, reported, turn } from "./runner";
import type { Finding, Usage, Verdict } from "./types";
import { verdict } from "./verdict";

/** How many times, and how long after its first failure, a model waits out a rate limit that lifts within seconds. */
const SHORT_RETRIES = 3;
const SHORT_RETRY_BUDGET_MS = 60_000;

/** What a round asks its new CLI session: to review the whole change, or a later round's `laterPrompt`. */
export type Opening = { full: FullRound } | { later: string };

interface FreshRound {
	cli: Cli;
	harness: ReviewHarness;
	context: Context;
	/** Where the reviewer reads the head. */
	cwd: string;
	opening: Opening;
	direct?: boolean;
	/** The findings the round settles, numbered from 1. */
	earlier: Finding[];
	/** Whether the reply reports a contributor PR's security pass. */
	contributor?: boolean;
	/** Hears each session a turn opened, whether the round finished or not, since each spent tokens. */
	opened?: (session: string) => void;
	retryBudget?: RetryBudget;
}

/** The short waits a run's seats may still spend on retries. */
export interface RetryBudget {
	retries: number;
	limitedAt?: number;
}

/** A round's reply from its one CLI session. */
export interface Fresh {
	checked: Verdict;
	session: string;
	usage: Usage[];
}

/**
 * Run a round's turns in one new CLI session: a whole-change review turn and then a findings turn for a reviewer with a
 * native review, else one findings turn, and one repair turn for a reply that breaks the schema. Every turn must stay
 * in the session that read the change.
 */
export async function freshRound(round: FreshRound): Promise<Fresh> {
	const { cli, harness, context, cwd, opening, earlier, contributor } = round;
	const reviewer = REVIEWERS[harness];
	const usage: Usage[] = [];
	let session: string | undefined;
	let phase: Usage["turn"] | "repair" = "findings";
	const retryBudget = round.retryBudget ?? { retries: 0 };
	const step = async (call: () => Turn, name: Usage["turn"] | "repair") => {
		phase = name;
		let done: Reply;
		for (;;) {
			cli.failed = undefined;
			cli.failedUsage = undefined;
			try {
				done = await turn(cli, call(), cwd, context.model, phase);
				break;
			} catch (error) {
				// A seat cancelled by a sibling's failure must not mistake that abort, or a limit racing it, for its own.
				if (cli.signal?.aborted) throw error;
				// A transient rate limit that lifts within seconds, as a shared org's TPM, is contention to wait out, not a
				// reason to lose the seat; any other limit fails at once. The budget is this round's alone: a seat that
				// exhausts it is passed over, and a sibling's failure reseats it at most once on the ladder, so carrying
				// state across seats would only leak one seat's history into another.
				const retry = error instanceof ReviewLimitError ? error.retry : null;
				if (retry === null) throw error;
				retryBudget.limitedAt ??= Date.now();
				if (retryBudget.retries >= SHORT_RETRIES || retry - retryBudget.limitedAt > SHORT_RETRY_BUDGET_MS) throw error;
				retryBudget.retries++;
				// The failed attempt may have spent tokens, which the retry's own session would otherwise drop.
				// `turn` sets these, which the narrowing from clearing them above misses.
				const spent = cli.failedUsage as Reply["usage"];
				const failed = cli.failed as string | undefined;
				if (failed !== undefined && failed !== session) round.opened?.(failed);
				else if (reported(spent)) usage.push({ turn: phase === "repair" ? "findings" : phase, ...spent });
				// Recorded once here, so a cancelled wait never records it again.
				cli.failed = undefined;
				cli.failedUsage = undefined;
				await sleep(Math.max(0, retry - Date.now()), undefined, { signal: cli.signal });
			}
		}
		if (done.session === undefined)
			throw new ReviewFailure(`${harness} ${context.model} ${phase} turn: missing session`);
		if (session !== undefined && done.session !== session) {
			cli.failed = done.session;
			throw new ReviewFailure(`${harness} ${context.model} ${phase} turn: session mismatch`);
		}
		session = done.session;
		if (done.structured === undefined && !done.text?.trim())
			throw new ReviewFailure(`${harness} ${context.model} ${phase} turn: no review output`);
		if (reported(done.usage)) usage.push({ turn: phase === "repair" ? "findings" : phase, ...done.usage });
		return done;
	};
	// One turn that replies in the schema. A reply that breaks it, as from a proxy that ignores it, gets one turn to
	// reformat; a second failure throws, saving no round so the head stays eligible for retry. A reviewer that says it did
	// not review the head fails closed, since a reformat would only invent a verdict.
	const reply = async (prompt: string): Promise<Verdict> => {
		const first = await step(
			() =>
				session === undefined ? reviewer.ask(context, randomUUID(), prompt) : reviewer.resume(context, session, prompt),
			"findings",
		);
		try {
			return verdict(first, earlier.length, contributor);
		} catch (error) {
			if (error instanceof UnreviewedError || !(error instanceof Error)) throw error;
			const repair = repairPrompt(error.message, context.schema, earlier.length);
			const repaired = await step(() => reviewer.resume(context, session!, repair), "repair");
			try {
				return verdict(repaired, earlier.length, contributor);
			} catch (again) {
				if (!(again instanceof Error) || again instanceof UnreviewedError) throw again;
				throw new ReviewFailure(
					`${harness} ${context.model} reply broke the schema after a repair turn`,
					`${again.message} after a repair turn (first reply: ${error.message})`,
				);
			}
		}
	};
	try {
		if ("full" in opening && reviewer.review && !round.direct) {
			await step(() => reviewer.review!(context, randomUUID(), reviewPrompt(opening.full, "native")), "review");
			const checked = await reply(reportPrompt(opening.full.head, earlier));
			return { checked, session: session!, usage };
		}
		const checked = await reply("later" in opening ? opening.later : reviewPrompt(opening.full, "schema"));
		return { checked, session: session!, usage };
	} catch (error) {
		if (error instanceof UnreviewedError) error.message = `${harness} ${context.model} ${phase} turn: ${error.message}`;
		throw error;
	} finally {
		// A failed turn may have spent tokens in a different session.
		for (const id of new Set([session, cli.failed])) if (id !== undefined) round.opened?.(id);
	}
}
