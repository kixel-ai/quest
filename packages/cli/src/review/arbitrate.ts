// The tiebreaker-advisor's ruling on disputed or stalled findings.

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Size } from "@kixel-ai/quest-core";
import { git } from "../sys/git";
import { sameModel } from "../telemetry/models-record";
import { type Answer, ask, type Question } from "./ask";
import { ReviewerUnavailableError, type Skip, skipLine, TiebreakOutageError, UnansweredError } from "./errors";
import { instructionsPrompt, questOf } from "./instructions";
import { ADVICE, type Model, TIEBREAKER } from "./models";
import { contributorBody, rulesParts, SECURITY_SCOPE, scope, splitParts } from "./prompt";
import type { Judgments, Seated, Shared } from "./seats";
import {
	type AdviceTrigger,
	adviceSchema,
	DISPUTE_SCHEMA,
	disputePrompt,
	findingId,
	needsDecision,
	openIndexed,
	parseDispute,
	parseTiebreak,
	ruled,
	ruledDisputes,
	type Tiebreak,
	tiebreakPrompt,
	unruled,
	verdictsFor,
} from "./tiebreak";
import { openFindings, type Round } from "./types";

/** `seated` with the findings the tiebreaker closed in its round, run seat `r`, marked closed and out of its open list. */
export function closeRuled(seated: Seated, tiebreak: Tiebreak, r: number): Seated {
	const closing = tiebreak.rulings
		.filter((each) => each.closed && each.round === r)
		.map(({ finding, reason }) => ({ finding, reason }));
	if (closing.length === 0) return seated;
	const round: Round = { ...seated.round, closed: [...(seated.round.closed ?? []), ...closing] };
	const saved = seated.session.rounds;
	// A replay displays accepted findings, but its response list is already empty. Never rebuild it from the post.
	const rounds = round.unchanged ? saved : [...saved.slice(0, -1), { ...saved.at(-1)!, findings: openFindings(round) }];
	return { round, session: { ...seated.session, rounds, last: round } };
}

/**
 * What follows the second reviewer's `judgments`: the tiebreaker rules on each finding one seat holds and the other
 * refutes, and at a `trigger` the advisor weighs the whole PR. A dispute the tiebreaker cannot rule on stays open for
 * the writer. Undefined when nothing was judged and no trigger is due.
 */
export async function arbitrate(
	shared: Pick<
		Shared,
		| "root"
		| "branch"
		| "base"
		| "change"
		| "files"
		| "rules"
		| "split"
		| "contributor"
		| "trusted"
		| "given"
		| "dir"
		| "env"
		| "queued"
	> & {
		level: Size;
		manual: boolean;
		trigger: AdviceTrigger | null;
		signal: AbortSignal | undefined;
	},
	rounds: Round[],
	judgments: Judgments | undefined,
	responses: string | undefined,
): Promise<Tiebreak | undefined> {
	const { trigger } = shared;
	if (judgments === undefined && trigger === null) return undefined;
	const { disputes = [], ...judged } = judgments ?? {};
	const disputedIds = new Set(disputes.map((each) => each.id));
	const agreed = rounds
		.flatMap((round, r) => openIndexed(round).map(({ index, finding }) => ({ id: findingId(r, index), finding })))
		.filter((each) => !disputedIds.has(each.id));
	const { root, change } = shared;
	const context = [
		scope(change),
		...rulesParts(shared.rules),
		...splitParts(shared.split),
		...(shared.contributor === null
			? []
			: [
					contributorBody(shared.contributor),
					`${SECURITY_SCOPE} Judge each \`Security pass:\` finding against that scope: refute or dismiss one that falls ` +
						"outside it or reports no problem, and say explicitly in your reason that it is outside the security-pass scope.",
				]),
	];
	const instructions = instructionsPrompt(shared.base.sha, shared.files);
	const spent: Answer<unknown, Model>["spent"] = [];
	const skipped: Skip[] = [];
	// One read-only question, its diff written to a directory of its own.
	const question = async <T>(
		entries: readonly Model[],
		fields: Pick<Question<T, Model>, "schema" | "prompt" | "who" | "task" | "parse">,
	): Promise<Answer<T, Model>> => {
		const readable = mkdtempSync(join(shared.dir, "tiebreak-"));
		try {
			return await ask<T, Model>(entries, {
				cwd: root,
				dir: shared.dir,
				env: shared.env,
				instructions,
				head: change.head,
				ranges: [`${change.mergeBase}..${change.head}`],
				readable,
				trusted: shared.trusted,
				// A failed turn, as agy's on a dropped connection, passes the question to the next model.
				failover: true,
				spent,
				skipped,
				...(shared.signal !== undefined && { signal: shared.signal }),
				...fields,
			});
		} finally {
			rmSync(readable, { recursive: true, force: true });
		}
	};
	// Each turn spent tokens whatever it ended in, so each is queued for a records flush with its own start/end.
	const queue = () => {
		for (const { entry, usage, session, captured, start: from, end } of spent) {
			if (session === undefined) continue;
			shared.queued({
				harness: entry.harness,
				session,
				start: from,
				role: "advising",
				...(entry.harness === "agy" && {
					untracked: {
						model: entry.model,
						effort: entry.effort,
						input: usage?.input ?? 0,
						cached: usage?.cached ?? 0,
						output: usage?.output ?? 0,
						end: Math.max(from, end),
						...(captured && { captured }),
					},
				}),
			});
		}
	};
	// Null when no model could answer, which leaves the caller to go on without it.
	const attempt = async <T>(asked: Promise<Answer<T, Model>>): Promise<Answer<T, Model> | null> => {
		try {
			return await asked;
		} catch (error) {
			if (shared.signal?.aborted) throw error;
			if (error instanceof ReviewerUnavailableError || error instanceof UnansweredError) return null;
			throw error;
		}
	};
	const ids = disputes.map((each) => each.id);
	const isTiebreaker = ({ model }: { model: string }) => sameModel(model, TIEBREAKER.model);
	// A seated tiebreaker is a party to the dispute.
	const seated = disputes.length > 0 && rounds.some(isTiebreaker);
	if (seated) skipped.push({ ...TIEBREAKER, reason: "holds a seat" });
	const contested = disputes.length > 0 && !seated;
	const none = { verdict: null, approaches: [], recommendation: null, rationale: null, steps: [] };
	const outcome = {
		head: change.head,
		mergeBase: change.mergeBase,
		...(shared.given.body !== null && { body: shared.given.body }),
		...judged,
		skipped,
	};
	const left = disputes.length > 0 && { unruled: unruled(disputes) };
	try {
		if (trigger === null) {
			// Outside an advisor trigger, disputes run a focused ruling-only tiebreaker without whole-PR advice.
			const answer = contested
				? await attempt(
						question([TIEBREAKER], {
							schema: DISPUTE_SCHEMA,
							prompt: disputePrompt({ context, disputes, responses }),
							who: "tiebreaker",
							task: "rule on the disputed findings",
							parse: (value) => parseDispute(value, ids),
						}),
					)
				: null;
			if (answer === null) return { ...outcome, ...none, advisor: null, rulings: [], ...left, decide: false };
			return {
				...outcome,
				...none,
				advisor: { ...answer.entry, session: answer.session },
				...ruledDisputes(disputes, answer.value),
			};
		}
		const third = trigger !== "stall";
		// Contributor commit bodies are untrusted, so pass subjects only on contributor PRs.
		const commitFormat = shared.contributor !== null ? "%h %s" : "- %h %B";
		const commits = git(root, ["log", "--reverse", `--format=${commitFormat}`, `${change.mergeBase}..${change.head}`]);
		const quest = questOf(root, shared.base.sha, shared.branch);
		const advise = (entries: readonly Model[], rules: boolean) => {
			const verdicts = verdictsFor(trigger, !rules && disputes.length > 0);
			return question(entries, {
				schema: adviceSchema(verdicts),
				prompt: tiebreakPrompt({ context, commits, quest, disputes, rules, agreed, responses, trigger }),
				who: "advisor",
				task: `advise on ${third ? "the third run with open findings" : "the stall checkpoint"}`,
				// Whatever it says of the disputes, it rules on none.
				parse: (value) =>
					rules
						? parseTiebreak(value, ids, verdicts)
						: parseTiebreak({ ...(value as object), rulings: [] }, [], verdicts),
			});
		};
		// Only the tiebreaker's advice may rule. Any other advisor gives a verdict and leaves the disputes open.
		const { models } = ADVICE[shared.level];
		const ruling = contested ? await attempt(advise(models.filter(isTiebreaker), true)) : null;
		let answer = ruling;
		if (answer === null) {
			try {
				answer = await advise(contested ? models.filter((each) => !isTiebreaker(each)) : models, false);
			} catch (error) {
				if (shared.signal?.aborted) throw error;
				if (error instanceof ReviewerUnavailableError || error instanceof UnansweredError)
					throw new TiebreakOutageError(
						`the run stops: ${[...(contested ? skipped.filter(isTiebreaker).map(skipLine) : []), error.message].join("; ")}`,
					);
				throw error;
			}
		}
		const { rulings, decide } = ruled(
			ruling === null ? [] : disputes,
			answer.value,
			shared.manual,
			shared.contributor !== null,
		);
		const open = ruling === null ? disputes.length : rulings.filter((each) => !each.closed).length;
		const { verdict, approaches, recommendation, rationale, steps, test } = answer.value;
		const cleared = third && agreed.length === 0 && open === 0;
		return {
			...outcome,
			advisor: { ...answer.entry, session: answer.session },
			rulings,
			...(ruling === null && left),
			// Rulings that dismiss every finding leave no third failure, so its advice answers nothing.
			...(cleared ? none : { verdict, approaches, recommendation, rationale, steps, ...(test && { test }) }),
			decide: cleared ? rulings.some(needsDecision) : decide,
		};
	} finally {
		// Each turn spent tokens whatever it ended in.
		queue();
	}
}
