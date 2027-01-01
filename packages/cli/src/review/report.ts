// A run's rounds and next step as `quest review` prints them.

import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import type { Audit } from "./audit";
import { skipLine } from "./errors";
import type { Recorded } from "./record";
import { type Decision, type Finding, flat, located, type ReviewResult, type Round, seatKey } from "./types";

/**
 * The author's next step after a run's `rounds`, printed last so each step of the procedure arrives when it
 * applies: answering a round's findings, asking the maintainer once they stalled for `stallReason`, or nothing left to do
 * but ask about the `decisions` its reviewers flagged. On a `contributor`'s PR the answers stay out of the body, whose
 * every edit voids its security pass.
 */
function nextStep(
	rounds: Round[],
	{
		decisions = 0,
		contributor = false,
		orchestrator = false,
		accepts = false,
		asksNone = false,
		stallReason,
	}: {
		decisions?: number;
		contributor?: boolean;
		orchestrator?: boolean;
		/** Whether the orchestrator may accept the open findings. */
		accepts?: boolean;
		asksNone?: boolean;
		stallReason?: string;
	} = {},
): string {
	const open = rounds.some((round) => round.findings.length > 0);
	if (open && stallReason !== undefined) return `next escalate: ${escalation(stallReason, accepts)}`;
	if (open)
		return "next respond: evaluate each finding skeptically; fix real bugs with the smallest change (or deletion), or refute with evidence or scope/complexity pushback, commit, rerun the checks the fixes affect, push, then run the next round with --responses, one response per finding by its number";
	const done = rounds.some((round) => round.notes.length > 0)
		? "next done: no finding holds this head; its notes are yours to take or leave, and need no answer"
		: "next done: no findings remain on this head";
	if (decisions === 0) return done;
	if (orchestrator && !contributor)
		return `${done}; the orchestrator settles the ${decisions} flagged decision(s) as \`Orchestrator:\` in the PR's \`## Decisions\`, but asks the maintainer about any on irreversible operations, trust boundaries, agent rules, quest or PR drops, or unsure long-term direction, and change nothing for them before that`;
	if (!contributor && asksNone)
		return `${done}; settle consequential flagged decision(s) (${decisions} listed) with the maintainer as \`Maintainer:\` (or the coordinator settles minor internal ones as \`Orchestrator:\`) in the PR's \`## Decisions\`, and change nothing for them before that`;
	return `${done}; the maintainer settles the ${decisions} flagged decision(s), so ask, record each answer ${contributor ? "in a PR comment, never its body" : "as `Maintainer:` in the PR's `## Decisions`"}, and change nothing for them before that`;
}

const escalation = (stallReason: string, accepts: boolean) =>
	accepts
		? `${stallReason}; stop iterating — the orchestrator decides whether to change approach or accept findings with --orchestrator, and asks the maintainer before dropping the PR`
		: `${stallReason}; stop iterating and ask the maintainer whether to change approach, accept findings, or drop the PR`;

/** How a run left its head: passed, findings to answer, which the maintainer does first once `stalled`, or nothing GitHub counts. */
export const disposition = s.enum(["done", "respond", "unrecorded"]);

/**
 * What a finished run means for its author, and the line that says so: `done` or `respond` once GitHub attests it, else
 * `unrecorded`, whatever it found. `record` is where it went, absent when `recordError` stopped it.
 */
export function conclusion(
	{
		rounds,
		decisions,
		askFirst,
		body,
		accepted,
		acceptedBy,
		orchestratorDecisions,
		guarded,
		stallReason,
	}: ReviewResult,
	record: Recorded | undefined,
	recordError: string | null,
): { disposition: Infer<typeof disposition>; next: string } {
	const accepts = orchestratorDecisions === true && body === undefined && guarded !== true;
	const open = rounds.reduce((sum, round) => sum + round.findings.length, 0);
	const status = record !== undefined && "url" in record ? record.status : undefined;
	if (record !== undefined && "url" in record && status === undefined) {
		if (accepted !== undefined)
			return {
				disposition: "done",
				next: `next done: the ${acceptedBy === "orchestrator" ? "orchestrator" : "maintainer"} accepted the findings left open on this head`,
			};
		return {
			disposition: open > 0 ? "respond" : "done",
			next: nextStep(rounds, {
				decisions: decisions?.length,
				contributor: body !== undefined,
				orchestrator: orchestratorDecisions === true,
				accepts,
				asksNone: Array.isArray(askFirst) && askFirst.length === 0,
				stallReason,
			}),
		};
	}
	if (accepted !== undefined)
		return {
			disposition: "unrecorded",
			next:
				recordError !== null
					? "next stop: the acceptance was not recorded; fix what the error names, then accept again"
					: "next stop: an acceptance counts only once a maintainer's token sets the quest review status on the pushed head",
		};
	const why =
		recordError !== null
			? "the round was not recorded; fix what the error names, then review again"
			: status !== undefined
				? `the head has no status, since ${"skipped" in status ? status.skipped : status.refused}`
				: `nothing was recorded, since ${record !== undefined && "skipped" in record ? record.skipped : "no record was made"}`;
	const answer =
		open === 0
			? ""
			: stallReason !== undefined
				? `; ${escalation(stallReason, accepts)}`
				: `; it left ${open} finding(s) open, which the next round takes --responses for`;
	return { disposition: "unrecorded", next: `next stop: ${why}${answer}` };
}

/**
 * The plain report: the size, base, and head the reviewers share, its level, each reviewer skipped since it could not run, then
 * each reviewer's round, one record per line, and its findings, numbered across the reviewers in order, each with its
 * body indented.
 */
export function roundLines({
	rounds,
	level,
	skipped,
	head,
	base,
	sized,
	accepted,
	acceptedBy,
	unneeded,
	decisions = [],
	askFirst,
}: Omit<ReviewResult, "state">): string[] {
	const lines = [
		`size ${sized.size} ${sized.from}`,
		`base ${base.sha} ${base.ref}`,
		`head ${head}`,
		// Held when an earlier head of the branch reviewed higher than this one's size.
		`level ${level}${sized.size === level ? "" : " held"}`,
		...skipped.map((skip) => `skipped ${skipLine(skip)}`),
		...(unneeded
			? [
					`not needed ${unneeded.harness} ${unneeded.model} ${unneeded.effort} ${unneeded.seat} (it reviewed these files in an earlier round, the change has touched no new file since, and the first reviewer settles any finding it left open)`,
				]
			: []),
	];
	let number = 0;
	for (const round of rounds) {
		const reviewedHead = round.head === head ? "this head" : round.head;
		lines.push(
			...reviewerLines(
				round,
				accepted !== undefined
					? [
							`accepted round ${round.round} of ${reviewedHead}, for the ${acceptedBy === "orchestrator" ? "orchestrator's" : "maintainer's"} reason; no reviewer ran`,
						]
					: round.unchanged
						? [`unchanged round ${round.round} reviewed ${reviewedHead} and found nothing; no reviewer ran`]
						: [],
				number,
			),
		);
		number += round.findings.length;
	}
	return [...lines, ...flaggedLines(decisions, askFirst)];
}

/** The branch's or range's flagged decisions, each with any seats that flagged it, and the gates it trips. */
function flaggedLines(decisions: (Decision & { seats?: readonly string[] })[], askFirst?: readonly string[]): string[] {
	const lines: string[] = [];
	// Like notes, unnumbered.
	if (decisions.length > 0) lines.push("", `decisions ${decisions.length}`);
	for (const decision of decisions)
		lines.push(
			"",
			`- ${decision.seats ? `${decision.seats.join(",")} ` : ""}${codeSpan(located(decision))} ${decision.title}`,
			...decision.body.split("\n").map((l) => `  ${l}`),
		);
	if (askFirst !== undefined) lines.push("", `ask-first ${askFirst.join(" ") || "none"}`);
	return lines;
}

/** Render a location as a CommonMark code span, preserving any backticks in a path. */
function codeSpan(value: string): string {
	let length = 1;
	for (const [run] of value.matchAll(/`+/g)) length = Math.max(length, run.length + 1);
	const fence = "`".repeat(length);
	const padding = /^[` ]|[` ]$/.test(value) ? " " : "";
	return `${fence}${padding}${value}${padding}${fence}`;
}

/** The report of an audit of `base..head`, which no branch or PR holds. */
export const auditLines = (audit: Audit): string[] => [
	`base ${audit.base}`,
	`merge-base ${audit.mergeBase}`,
	`head ${audit.head}`,
	...reviewerLines(audit),
	...flaggedLines(audit.decisions, audit.askFirst ?? undefined),
];

/** One reviewer's round, with the `ran` lines on how it came to be, its findings numbered after the `before` earlier ones. */
function reviewerLines(round: Reported, ran: string[] = [], before = 0): string[] {
	const raisedBy = ({ raised }: Finding) => (raised ? ` (raised by ${seatKey(raised)})` : "");
	const indented = (text: string) => text.split("\n").map((line) => `  ${line}`);
	const lines = [
		"",
		`reviewer ${round.reviewer} ${round.model} ${round.effort}${round.seat ? ` ${round.seat}` : ""}`,
		`session ${round.session}`,
		...(round.round === undefined ? [] : [`round ${round.round}`]),
		...ran,
		...round.usage.map((u) => `usage ${u.turn} input ${u.input} cached ${u.cached} output ${u.output}`),
		`score ${round.score} ${flat(round.rationale)}`,
		...(round.recommendation === null ? [] : [`recommendation ${flat(round.recommendation)}`]),
		`findings ${round.findings.length}`,
	];
	for (const [index, finding] of round.findings.entries())
		lines.push(
			"",
			`${before + index + 1}. ${finding.severity} ${located(finding)} ${finding.title}${raisedBy(finding)}`,
			...indented(finding.body),
		);
	// Notes carry no number, since nothing answers them.
	if (round.notes.length > 0) lines.push("", `notes ${round.notes.length}`);
	for (const note of round.notes) lines.push("", `- ${located(note)} ${note.title}`, ...indented(note.body));
	const settled = round.earlier?.findings ?? [];
	if (settled.length > 0) lines.push("", `earlier ${settled.length} ${round.earlier!.head ?? "from another host"}`);
	for (const finding of settled) {
		lines.push(
			"",
			`${finding.number}. ${finding.disposition} ${finding.severity} ${located(finding)} ${finding.title}${raisedBy(finding)}`,
			`  ${finding.reason.replace(/\s+/g, " ").trim()}`,
		);
	}
	return lines;
}

/** What a report prints of a round, which an audit has no branch or earlier round for. */
type Reported = Pick<
	Round,
	"reviewer" | "seat" | "model" | "effort" | "session" | "usage" | "score" | "rationale" | "recommendation"
> &
	Pick<Round, "findings" | "notes"> &
	Partial<Pick<Round, "round" | "earlier">>;
