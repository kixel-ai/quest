// One reviewer's round in a fresh session, with its retries and format repair.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Captured } from "../telemetry/sessions";
import { ReviewFailure, ReviewLimitError, UnreviewedError } from "./errors";
import type { ReviewHarness } from "./harness";
import { REVIEWERS } from "./harnesses";
import type { Context, Reply, Turn } from "./harnesses/types";
import { type FullRound, type Judging, judgePrompt, repairPrompt, reportPrompt, reviewPrompt } from "./prompt";
import { type Cli, reported, saveSchema, turn } from "./runner";
import { JUDGE_SCHEMA, type Judged, type Judgment, parseJudgments } from "./tiebreak";
import type { Finding, Usage, Verdict } from "./types";
import { replied, schema, verdict } from "./verdict";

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
	responses?: string;
	/** Another reviewer's findings the session judges once its own review is done, and what it weighs them by. */
	judging?: { judged: Promise<Judged[]>; responses?: string };
	/** Whether the reply reports a contributor PR's security pass. */
	contributor?: boolean;
	/** Hears each session a turn opened, whether the round finished or not, since each spent tokens. */
	opened?: (session: string, tokens: Omit<Usage, "turn">[], captured?: Captured) => void;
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
	/** The session's judgments of the findings it was given. */
	rulings: Judgment[];
	session: string;
	usage: Usage[];
}

/**
 * Run a round's turns in one new CLI session: a whole-change review turn and then a findings turn for a reviewer with a
 * native review, else one findings turn, and one repair turn for a reply that breaks the schema. It judges another
 * reviewer's findings only once its own review is done: with the native review's report, else in one turn more. Every
 * turn must stay in the session that read the change.
 */
export async function freshRound(round: FreshRound): Promise<Fresh> {
	const { cli, harness, context, cwd, opening, earlier, responses, contributor } = round;
	const reviewer = REVIEWERS[harness];
	const usage: Usage[] = [];
	let session: string | undefined;
	let phase: Usage["turn"] | "repair" = "findings";
	// What a repair turn's usage counts as.
	let repairs: Usage["turn"] = "findings";
	const retryBudget = round.retryBudget ?? { retries: 0 };
	let failedLimited = false;
	const captured = new Map<string, Captured>();
	const step = async (call: () => Turn, name: Usage["turn"] | "repair") => {
		phase = name;
		let done: Reply;
		for (;;) {
			cli.failed = undefined;
			cli.failedUsage = undefined;
			cli.failedCaptured = undefined;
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
				const tokens = spent !== undefined && reported(spent) ? [spent] : [];
				if (failed !== undefined && cli.failedCaptured) captured.set(failed, cli.failedCaptured);
				// As below, an `agy` 429 that reported no tokens opened no session worth recording.
				if (failed !== undefined && failed !== session && (harness !== "agy" || tokens.length > 0))
					round.opened?.(failed, tokens, cli.failedCaptured);
				else if (spent !== undefined && reported(spent))
					usage.push({ turn: phase === "repair" ? repairs : phase, ...spent });
				// Recorded once here, so a cancelled wait never records it again.
				cli.failed = undefined;
				cli.failedUsage = undefined;
				cli.failedCaptured = undefined;
				await sleep(Math.max(0, retry - Date.now()), undefined, { signal: cli.signal });
			}
		}
		if (done.session === undefined)
			throw new ReviewFailure(`${harness} ${context.model} ${phase} turn: missing session`);
		if (session !== undefined && done.session !== session) {
			cli.failed = done.session;
			if (done.captured) captured.set(done.session, done.captured);
			throw new ReviewFailure(`${harness} ${context.model} ${phase} turn: session mismatch`);
		}
		session = done.session;
		if (done.captured) captured.set(done.session, done.captured);
		if (done.structured === undefined && !done.text?.trim())
			throw new ReviewFailure(`${harness} ${context.model} ${phase} turn: no review output`);
		if (reported(done.usage)) usage.push({ turn: phase === "repair" ? repairs : phase, ...done.usage });
		return done;
	};
	// One turn that replies in `format`. A reply that breaks it, as from a proxy that ignores it, gets one turn to
	// reformat; a second failure throws, saving no round so the head stays eligible for retry. A reviewer that says it did
	// not review the head fails closed, since a reformat would only invent a verdict.
	const reply = async <T>(
		prompt: string,
		format: { required: readonly string[] },
		parse: (reply: Reply) => T,
		name: "findings" | "judgment" = "findings",
	): Promise<T> => {
		repairs = name;
		const asked: Context =
			format === context.schema
				? context
				: { ...context, schema: format, schemaFile: saveSchema(dirname(context.schemaFile), format) };
		const first = await step(
			() =>
				session === undefined ? reviewer.ask(asked, randomUUID(), prompt) : reviewer.resume(asked, session, prompt),
			name,
		);
		try {
			return parse(first);
		} catch (error) {
			if (error instanceof UnreviewedError || !(error instanceof Error)) throw error;
			const repair = repairPrompt(error.message, format, name === "judgment" ? 0 : earlier.length);
			const repaired = await step(() => reviewer.resume(asked, session!, repair), "repair");
			try {
				return parse(repaired);
			} catch (again) {
				if (!(again instanceof Error) || again instanceof UnreviewedError) throw again;
				throw new ReviewFailure(
					`${harness} ${context.model} reply broke the schema after a repair turn`,
					`${again.message} after a repair turn (first reply: ${error.message})`,
				);
			}
		}
	};
	const checked = (reply: Reply) => verdict(reply, earlier.length, { responses, contributor });
	const rulingsOn = (judged: Judged[], reply: Reply) =>
		parseJudgments(
			replied(reply, "the reviewer's reply"),
			judged.map((each) => each.id),
		);
	const peers = async (): Promise<Judging | undefined> => {
		const judged = (await round.judging?.judged) ?? [];
		return judged.length === 0 ? undefined : { judged, responses: round.judging!.responses, contributor };
	};
	const plain = schema(earlier.length, contributor);
	try {
		if ("full" in opening && reviewer.review && !round.direct) {
			await step(() => reviewer.review!(context, randomUUID(), reviewPrompt(opening.full, "native")), "review");
			const judging = await peers();
			const prompt = reportPrompt(opening.full.head, earlier, judging);
			const both = await reply(prompt, judging ? schema(earlier.length, contributor, true) : plain, (reported) => ({
				checked: checked(reported),
				rulings: judging ? rulingsOn(judging.judged, reported) : [],
			}));
			return { ...both, session: session!, usage };
		}
		const found = await reply(
			"later" in opening ? opening.later : reviewPrompt(opening.full, "schema"),
			plain,
			checked,
		);
		const judging = await peers();
		const rulings = judging
			? await reply(judgePrompt(judging), JUDGE_SCHEMA, (judged) => rulingsOn(judging.judged, judged), "judgment")
			: [];
		return { checked: found, rulings, session: session!, usage };
	} catch (error) {
		failedLimited = error instanceof ReviewLimitError;
		if (error instanceof UnreviewedError) error.message = `${harness} ${context.model} ${phase} turn: ${error.message}`;
		throw error;
	} finally {
		if (context.isolatedDir?.path !== undefined) rmSync(context.isolatedDir.path, { recursive: true, force: true });
		// A failed turn may have spent tokens in a different session, except an isolated `agy` 429 quota rejection
		// that reported no tokens.
		for (const id of new Set([session, cli.failed])) {
			if (id === undefined) continue;
			const tokens =
				id === session
					? [...usage, ...(cli.failed === session && reported(cli.failedUsage) ? [cli.failedUsage] : [])]
					: reported(cli.failedUsage)
						? [cli.failedUsage]
						: [];
			if (harness === "agy" && id !== session && failedLimited && tokens.length === 0) continue;
			round.opened?.(id, tokens, id === cli.failed ? (cli.failedCaptured ?? captured.get(id)) : captured.get(id));
		}
	}
}
