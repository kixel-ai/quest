// Who may settle a PR body's decisions, and which writes to one are refused. Apart from the parsing in pr-body.ts so that
// `agent_rules` holds a change to these guards for a person without holding every formatting edit there.

import { rendered, SIZES, type Size } from "./doc";
import {
	type Caused,
	causedBy,
	causedByRefused,
	DECIDERS,
	type Decider,
	type DecisionItem,
	decisionCitations,
	decisions,
	decisionToken,
	type EditableSection,
	handBackItems,
	handedBack,
	hasActionWait,
	models,
	oneLine,
	type PrSection,
	readReview,
	recordedSize,
	reviewPlaces,
	reviewRefused,
	sections,
	settled,
	TASK,
	unreadable,
} from "./pr-body";
import { supersededReferences } from "./supersedes";
import { WAITING } from "./waiting";

/** Whether a `settler` entry may settle one `by` wrote. Only the maintainer settles `AFK (unsure):` or `Orchestrator:`. */
export function maySettle(settler: Decider | null, by: Decider | null, orchestrator: boolean): boolean {
	if (by === "agent" || by === "afk") return settler === "maintainer" || (orchestrator && settler === "orchestrator");
	return settler === "maintainer" && (by === "afk-unsure" || by === "orchestrator");
}

/** Each flagged location needs at least as many settling entries as there are items citing it. */
export function settlesReview(body: string, { orchestrator = false }: { orchestrator?: boolean } = {}): boolean {
	const cited = new Map<string, number>();
	for (const place of reviewPlaces(body)) cited.set(place, (cited.get(place) ?? 0) + 1);
	if (!cited.size) return false;
	const settled = decisionCitations(body).filter(
		({ by }) => by === "maintainer" || (orchestrator && by === "orchestrator"),
	);
	return [...cited].every(([place, count]) => settled.filter(({ places }) => places.has(place)).length >= count);
}

/** Who may settle another's decision. */
export type Settler = "maintainer" | "orchestrator";

/** The choice `by` confirms by relabeling its entry as their own. */
export interface Settlement {
	/** Its place in `## Decisions`, from 1; null only lists the unsettled ones, as a refusal. */
	index: number | null;
	/** The {@link decisionToken} it was listed with, which must still name it; null trusts `index` alone. */
	expect: string | null;
	by: Settler;
	/** What the entry says from now on, or null to keep its words. */
	text: string | null;
	/** Whether the base sets `[repo] decisions = "orchestrator"`. */
	orchestrator: boolean;
	/** Consider only `AFK (unsure):` entries, as the deprecated `--settle-afk` does. */
	unsure: boolean;
}

/** The entries of `body`'s `## Decisions` that nobody the base lets decide has settled. */
export const unsettledDecisions = (body: string, orchestrator: boolean): DecisionItem[] =>
	decisions(body).filter(
		({ by }) => by === "agent" || by === "afk" || by === "afk-unsure" || (by === "orchestrator" && !orchestrator),
	);

/** Why `settlement` may not relabel a decision in `body`, naming those it could, or null when it may. */
export function settleRefused(
	body: string,
	{ index, expect, by, text, orchestrator, unsure }: Settlement,
): string | null {
	const kind = unsure ? "AFK (unsure) decision" : "decision";
	const open = unsettledDecisions(body, orchestrator).filter((each) => !unsure || each.by === "afk-unsure");
	const listed = (why: string) =>
		open.length === 0
			? `the PR has no ${kind} left to settle`
			: `${why}:\n${open
					.map((each) =>
						unsure
							? `${each.index}: ${each.text}`
							: `${decisionToken(body, each.index)}: ${DECIDERS[each.by!]}: ${each.text}`,
					)
					.join("\n")}`;
	if (index === null) return listed(`name one ${kind} to settle`);
	const entry = decisions(body)[index - 1];
	if (entry === undefined || (expect !== null && expect !== decisionToken(body, index)))
		return listed(
			expect === null
				? `the PR has no decision ${index}; name one of these`
				: `decision ${expect} changed, moved, or was settled since it was listed; read the live ones and name one`,
		);
	const label = entry.by === null ? "unlabeled" : `${DECIDERS[entry.by]}:`;
	if (unsure && entry.by !== "afk-unsure")
		return listed(`decision ${index} is not an unsettled AFK (unsure) one; pick the --index of one of these`);
	if (!maySettle("maintainer", entry.by, orchestrator)) return `decision ${index} is ${label}, which needs no settling`;
	if (!maySettle(by, entry.by, orchestrator))
		return `only the maintainer may settle decision ${index}, which is ${label}${
			orchestrator || !maySettle(by, entry.by, true)
				? ""
				: ', since the base does not set [repo] decisions = "orchestrator"'
		}`;
	if (text !== null) return null;
	// A settler's entry also answers each flagged decision it cites, which whoever confirms this one may not have read.
	const flagged = new Set(readReview(body).places);
	const cited = [...decisionCitations(body)[index - 1]!.places].filter((place) => flagged.has(place));
	return cited.length === 0
		? null
		: `decision ${index} cites ${cited.join(", ")}, which ## Review flags, so keeping its words would answer that too; pass --text, citing the location only to settle both`;
}

const sizeRank = (size: Size): number => SIZES.indexOf(size);
const decisionKey = ({ by, text }: DecisionItem): string => `${by ?? ""}\u0000${text}`;
const causedKey = ({ repository, culprit, incident }: Caused): string =>
	`${repository}#${culprit}\u0000${incident ?? ""}`;
const counts = (values: readonly string[]) => {
	const found = new Map<string, number>();
	for (const value of values) found.set(value, (found.get(value) ?? 0) + 1);
	return found;
};
const missingFrom = (before: readonly string[], after: readonly string[]): string[] => {
	const remaining = counts(after);
	return before.flatMap((value) => {
		const count = remaining.get(value) ?? 0;
		if (count > 0) {
			remaining.set(value, count - 1);
			return [];
		}
		return [value];
	});
};

/** Every parsed `Supersedes:` reference, so a full-body edit cannot hide one from landing. */
const supersedesKeys = (body: string): string[] =>
	supersededReferences(body).map(({ repository, number, head }) => `${repository ?? ""}#${number}\u0000${head ?? ""}`);

/** The question's own text stays the same when a malformed nested choice list is repaired. */
const waitingItems = (body: string) => {
	const open: string[] = [];
	const checked: string[] = [];
	for (const { nodes } of sections(body, WAITING)) {
		const listed = nodes.filter((node) => node.type === "list").flatMap((list) => list.children);
		if (listed.length === 0) {
			const prose = oneLine(nodes.map(rendered).join(" ")).replace(TASK, "").trim();
			if (prose) open.push(prose);
			continue;
		}
		for (const item of listed) {
			const own = item.children.filter((child) => child.type !== "list" && child.type !== "code");
			const text = oneLine(own.map(rendered).join(" ")).replace(TASK, "").trim();
			if (text) (settled(body, item) ? checked : open).push(text);
		}
	}
	return { open, checked };
};

const modelWriteProblems = (body: string): string[] => {
	const sizes = models(body).sizes;
	if (sizes.length > 1) return [`the PR's ## Models record names ${sizes.length} sizes`];
	const size = sizes[0];
	if (size === undefined || (SIZES as readonly string[]).includes(size)) return [];
	if (size === "") return ["the PR's ## Models record has a Size: line that names no size"];
	return [`the PR's ## Models record names size ${size}, not one of ${SIZES.join(", ")}`];
};

const bodyWriteProblems = (body: string, before?: string, section?: EditableSection): string[] => {
	const problems: string[] = [];
	// A neighboring edit (including a link definition) may change how a section parses.
	const content = (source: string, title: PrSection) =>
		JSON.stringify(
			sections(source, title).map(({ nodes }) => nodes),
			(key, value) => (key === "position" ? undefined : value),
		);
	const changed = (title: PrSection) =>
		section === undefined ||
		section === title ||
		before === undefined ||
		content(before, title) !== content(body, title);
	const review = changed("Review") && reviewRefused(body);
	if (review) problems.push(review);
	const caused = causedByRefused(body);
	if (caused !== null) problems.push(caused);
	if (changed("Waiting"))
		for (const item of handBackItems(body))
			if (item.problems.length > 0) problems.push(...item.problems.map(({ message }) => message));
	if (changed("Models")) {
		if (models(body).implementers.length > 0)
			problems.push("## Models cannot contain Implementer: lines; record the model size without naming an implementer");
		problems.push(...modelWriteProblems(body));
	}
	return problems;
};
/**
 * Reasons a PR-body write must be refused. The governance checks are intentionally pure so create, full replacement,
 * and section-scoped edits all make the same decision before a forge write.
 */
export function validatePrBodyWrite(
	after: string,
	options: { before?: string; section?: EditableSection; allowGovernanceBypass: boolean },
): string[] {
	const before = options.before;
	const complex = unreadable(after);
	if (complex !== null) return [complex];
	const reasons = bodyWriteProblems(after, before, options.section);
	if (options.allowGovernanceBypass) return reasons;
	if (before !== undefined && unreadable(before) !== null)
		return [
			...reasons,
			"the current PR description is too complex to check this edit against, so only a maintainer can replace it, with QUEST_USER_ASKED=1 or on GitHub",
		];

	const afterDecisions = decisions(after);
	if (before === undefined) {
		if (afterDecisions.some(({ by }) => by === "maintainer"))
			reasons.push("adding a Maintainer: decision requires quest pr decide --by maintainer with QUEST_USER_ASKED=1");
		return reasons;
	}

	if (handedBack(before) && !handedBack(after))
		reasons.push("removing ## Waiting belongs to quest pr ready, which records the hand-back before dropping it");
	else if (hasActionWait(before) && !hasActionWait(after))
		reasons.push("keep the physical action in ## Waiting so quest pr ready can require a human pick");
	const previous = waitingItems(before);
	const current = waitingItems(after);
	// A retained checkmark cannot settle a second copy of the same question.
	const newlyChecked = missingFrom(current.checked, previous.checked);
	const removedWait = missingFrom(previous.open, [...current.open, ...newlyChecked]);
	if (removedWait.length > 0) reasons.push(`deleting an unchecked ## Waiting item is forbidden: ${removedWait[0]}`);

	const beforeDecisions = decisions(before);
	const beforeMaintainer = beforeDecisions.filter(({ by }) => by === "maintainer").map(decisionKey);
	const afterMaintainer = afterDecisions.filter(({ by }) => by === "maintainer").map(decisionKey);
	if (
		missingFrom(beforeMaintainer, afterMaintainer).length > 0 ||
		missingFrom(afterMaintainer, beforeMaintainer).length > 0
	)
		reasons.push("adding, removing, or changing a Maintainer: decision belongs to quest pr decide --by maintainer");
	const protectedDecisions = beforeDecisions.map(decisionKey);
	const remainingDecisions = afterDecisions.map(decisionKey);
	if (missingFrom(protectedDecisions, remainingDecisions).length > 0)
		reasons.push("removing or relabeling an existing ## Decisions entry is forbidden");
	if (missingFrom(causedBy(before).map(causedKey), causedBy(after).map(causedKey)).length > 0)
		reasons.push("removing an existing ## Caused by culprit entry is forbidden; use quest pr caused-by to update it");

	const previousReview = readReview(before);
	const currentReview = readReview(after);
	if (missingFrom(previousReview.places, currentReview.places).length > 0)
		reasons.push("removing an already-cited ## Review location is forbidden");
	else if (missingFrom(previousReview.questions, currentReview.questions).length > 0)
		reasons.push("changing an already-cited ## Review question is forbidden; answer it in ## Decisions");
	if (missingFrom(supersedesKeys(before), supersedesKeys(after)).length > 0)
		reasons.push("removing a Supersedes: line is forbidden because it protects takeover and parked drafts");
	if (currentReview.count < previousReview.count)
		reasons.push(
			"removing an existing ## Review decision is forbidden. Cite its path:line and settle it in ## Decisions, or ask a maintainer to remove obsolete bullets",
		);

	const sizeBefore = recordedSize(before);
	if (sizeBefore !== null) {
		const sizeAfter = recordedSize(after);
		if (sizeAfter === null || sizeRank(sizeAfter) < sizeRank(sizeBefore))
			reasons.push(`## Models must keep Size: ${sizeBefore} or a larger recorded size`);
	}
	return reasons;
}
