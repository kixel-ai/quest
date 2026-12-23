// A run's rounds and next step as `quest review` prints them.

import { skipLine } from "./errors";
import { needsDecision, revises, type Tiebreak } from "./tiebreak";
import { type Finding, flat, located, openFindings, type Reviewed, type Round, seatKey } from "./types";

/**
 * The author's next step after a run's `rounds`, printed last so each step of the procedure arrives when it
 * applies: nothing left to do, answering a round's findings, or, at a checkpoint, handing the user the
 * disagreement rather than starting another round. `enforced` says the checkpoint locks the branch, as it does
 * everywhere but a PR's own build.
 */
export function nextStep(
	rounds: Round[],
	checkpoint = false,
	enforced = true,
	tiebreak?: Tiebreak,
	decisions = 0,
	accepted?: string,
): string {
	const locked = enforced
		? "; the branch is locked, and quest review refuses another round, --new, or --accept unless the picked command is prefixed with QUEST_USER_ASKED=1, which unlocks two more rounds (an unattended /quest-afk coordinator may instead prefix one round or --new with QUEST_AFK_UNLOCK=1, never --accept)"
		: "";
	if (tiebreak?.decide === true) {
		const why = [
			...tiebreak.rulings
				.filter(needsDecision)
				.map(
					(each) =>
						`${each.verdict === "uphold" ? "upheld" : "dismissed"} ${each.severity} ${located(each)} ${each.title}`,
				),
			...(tiebreak.verdict === "drop"
				? [`drop (${tiebreak.recommendation}): ${flat(tiebreak.rationale ?? "")}`]
				: tiebreak.verdict && tiebreak.verdict !== "keep"
					? [`${tiebreak.verdict} (${tiebreak.recommendation}): ${flat(tiebreak.rationale ?? "")}`]
					: []),
		];
		const dropLocked = enforced
			? "; the branch is locked, and only the user's pick (QUEST_USER_ASKED=1) unlocks another round, --new, or --accept"
			: "";
		return `next decide: the advisor handed this PR back to the maintainer (${why.join("; ")}): run no further round until the user picks to drop, revise, or accept it, as /quest-review describes${dropLocked}`;
	}
	if (accepted !== undefined) {
		const done = `next done: the advisor accepted the findings left open on this head (${flat(accepted)})`;
		return decisions === 0
			? done
			: `${done}; settle the ${decisions} flagged decision(s) via \`quest advise\` (or ask the user on \`quest-plan/*\` / \`quest-import/*\`)`;
	}
	if (tiebreak && revises(tiebreak.verdict) && tiebreak.body === undefined && !checkpoint) {
		const ruling = {
			revise: "recommends revising this PR",
			split:
				"ruled `split`: land the settled part here, rewrite the quest to what remains (or file an issue for it on a branch without a quest), and post the ruling in the PR's `Design change:` comment",
			redesign: "ruled `redesign`",
		}[tiebreak.verdict as "revise" | "split" | "redesign"];
		return `next revise: the advisor ${ruling} (${tiebreak.recommendation}): ${flat(tiebreak.rationale ?? "")} — apply its recommendation and steps directly (record \`Advisor:\` in PR \`## Decisions\`), commit, rerun affected checks, push, and run the next review round (\`--new\` if changing approach, or \`--responses\` for open findings)`;
	}
	if (rounds.every((round) => openFindings(round).length === 0)) {
		const done = rounds.some((round) => round.notes.length > 0)
			? "next done: no finding holds this head; its notes are yours to take or leave, and need no answer"
			: "next done: no findings remain on this head";
		return decisions === 0
			? done
			: `${done}; settle the ${decisions} flagged decision(s) via \`quest advise\` (or ask the user on \`quest-plan/*\` / \`quest-import/*\`), but fix nothing for them before advising`;
	}
	if (checkpoint)
		return `next decide: rounds of fixes did not settle these findings, so stop this approach: run no further round until the user picks to fix them as the reviewer recommends, accept them, drop the PR, or ask /quest-advice, as /quest-review describes${locked}`;
	const test =
		tiebreak?.verdict === "continue"
			? `the advisor ruled \`continue\` (${tiebreak.recommendation}), so add this behavior test and apply its steps (record \`Advisor:\` in PR \`## Decisions\`): ${flat(tiebreak.test ?? "")}; then `
			: "";
	return `next respond: ${test}evaluate each finding skeptically; fix real bugs with the smallest change (or deletion), or refute with evidence or scope/complexity pushback, commit, rerun the checks the fixes affect, push, then run the next round with --responses, one response per finding by its number`;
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
	tiebreak,
	unneeded,
	decisions = [],
}: Reviewed): string[] {
	const lines = [
		`size ${sized.size} ${sized.from}`,
		`base ${base.sha} ${base.ref}`,
		`head ${head}`,
		// Held when an earlier head of the branch reviewed higher than this one's size.
		`level ${level}${sized.size === level ? "" : " held"}`,
		...skipped.map((skip) => `skipped ${skipLine(skip)}`),
		...(unneeded
			? [
					`not needed ${unneeded.harness} ${unneeded.model} ${unneeded.effort} ${unneeded.seat} (codex left no finding open)`,
				]
			: []),
	];
	const raisedBy = ({ raised }: Finding) => (raised ? ` (raised by ${seatKey(raised)})` : "");
	let number = 0;
	for (const round of rounds) {
		// An unchanged reviewer has no outstanding responses, even when another seat has new findings.
		const open = openFindings(round).length;
		const replayed = round.unchanged && acceptedBy !== "maintainer" && open > 0;
		const reviewedHead = round.head === head ? "this head" : round.head;
		lines.push(
			"",
			`reviewer ${round.reviewer} ${round.model} ${round.effort}${round.seat ? ` ${round.seat}` : ""}`,
			`session ${round.session}`,
			`round ${round.round}`,
			...(accepted !== undefined && acceptedBy === "maintainer"
				? [`accepted round ${round.round} of ${reviewedHead}, for the maintainer's reason; no reviewer ran`]
				: round.unchanged
					? [
							replayed || acceptedBy === "advisor"
								? `accepted round ${round.round} of ${reviewedHead} (by advisor); no reviewer ran`
								: `unchanged round ${round.round} reviewed ${reviewedHead} and found nothing; no reviewer ran`,
						]
					: []),
			...round.usage.map((u) => `usage ${u.turn} input ${u.input} cached ${u.cached} output ${u.output}`),
			`score ${round.score} ${flat(round.rationale)}`,
			...(round.recommendation === null ? [] : [`recommendation ${flat(round.recommendation)}`]),
			// Only open findings take a number and need a response.
			`findings ${replayed ? 0 : open}${round.closed?.length ? ` closed ${round.closed.length}` : ""}`,
		);
		for (const [index, finding] of round.findings.entries()) {
			const settled = round.closed?.some((each) => each.finding === index + 1)
				? " (refuted by the tiebreaker)"
				: replayed
					? " (accepted by the advisor)"
					: "";
			lines.push(
				"",
				`${settled ? "-" : `${++number}.`} ${finding.severity} ${located(finding)} ${finding.title}${settled}${raisedBy(finding)}`,
				...finding.body.split("\n").map((l) => `  ${l}`),
			);
		}
		// Notes carry no number, since nothing answers them.
		if (round.notes.length > 0) lines.push("", `notes ${round.notes.length}`);
		for (const note of round.notes)
			lines.push("", `- ${located(note)} ${note.title}`, ...note.body.split("\n").map((l) => `  ${l}`));
		const settled = round.earlier?.findings ?? [];
		if (settled.length > 0) lines.push("", `earlier ${settled.length} ${round.earlier!.head}`);
		for (const finding of settled) {
			lines.push(
				"",
				`${finding.number}. ${finding.disposition} ${finding.severity} ${located(finding)} ${finding.title}${raisedBy(finding)}`,
				`  ${finding.reason.replace(/\s+/g, " ").trim()}`,
			);
		}
	}
	// The branch's flagged decisions, from every round, each with the seats that flagged it; like notes, unnumbered.
	if (decisions.length > 0) lines.push("", `decisions ${decisions.length}`);
	for (const decision of decisions)
		lines.push(
			"",
			`- ${decision.seats.join(",")} ${located(decision)} ${decision.title}`,
			...decision.body.split("\n").map((l) => `  ${l}`),
		);
	if (tiebreak !== undefined) lines.push("", ...tiebreakLines(tiebreak));
	return lines;
}

/**
 * The second reviewer's and tiebreaker's report: how many findings it judged each way, the tiebreaker that ruled and
 * those passed over, then each ruling on a disputed finding, or that none ruled, by where it is.
 */
function tiebreakLines(tiebreak: Tiebreak): string[] {
	const { judged } = tiebreak;
	return [
		...(judged
			? [`judged ${judged.harness} ${judged.model} ${judged.effort} agreed ${judged.agreed} refuted ${judged.refuted}`]
			: []),
		...tiebreak.skipped.map((skip) => `skipped tiebreaker ${skipLine(skip)}`),
		...(tiebreak.advisor === null
			? []
			: [`tiebreaker ${tiebreak.advisor.harness} ${tiebreak.advisor.model} ${tiebreak.advisor.effort}`]),
		...(tiebreak.verdict === null ? [] : [`verdict ${tiebreak.verdict}`]),
		...(tiebreak.recommendation ? [`recommendation ${flat(tiebreak.recommendation)}`] : []),
		...tiebreak.rulings.flatMap((each) => [
			"",
			`ruling ${each.verdict}${each.irreversible ? " irreversible" : ""}${each.closed ? " closed" : ""} ${each.severity} ${located(each)} ${each.title}`,
			`  refutation: ${flat(each.refutation)}`,
			`  ruling: ${flat(each.reason)}`,
		]),
		...(tiebreak.unruled ?? []).flatMap((each) => [
			"",
			`disputed ${each.severity} ${located(each)} ${each.title}`,
			`  refutation: ${flat(each.refutation)}`,
		]),
		...(tiebreak.rationale ? ["", `rationale ${flat(tiebreak.rationale)}`] : []),
		...(tiebreak.steps.length > 0
			? ["", ...tiebreak.steps.map((step, index) => `step ${index + 1}. ${flat(step)}`)]
			: []),
		...(tiebreak.test ? ["", `test ${flat(tiebreak.test)}`] : []),
	];
}
