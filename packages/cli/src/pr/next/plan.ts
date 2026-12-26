// `quest next`: what a coordinator does next. `gather` reads the open PRs, quests, and waits once, then `plan` sorts each
// into one typed action. `plan` is a pure function of those facts: it decides every gate a program can, and names the
// rest under `judge` for the coordinator. Nothing here writes.

import {
	branchQuest,
	hostMismatch,
	questBranch,
	questRole,
	size,
	standingHosts,
	treeIndex,
} from "@kixel-ai/quest-core/doc";
import { reviewerOutage } from "@kixel-ai/quest-core/idle";
import { staleWaits } from "@kixel-ai/quest-core/pr-policy";
import { ready } from "@kixel-ai/quest-core/ready";
import { type CheckedWait, unblocked } from "@kixel-ai/quest-core/unblocked";
import { onMaintainer, standingWaits } from "@kixel-ai/quest-core/waiting";
import { ADVICE, questWriters, WRITERS } from "../../review/models";
import { iterateWriters } from "../writers";
import { ACTIONS, JUDGE, type JudgeGate, type NextAction, reason } from "./action";
import { classify } from "./classify";
import type { NextFacts, PullState } from "./gather";
import { iterateSize, withRoutes } from "./route";

/** Branches quest's own skills and commands open, which their skill or quest already covers. */
const SKILL_BRANCH = /^(?:quest-[a-z]+|retire)\//;

const judging = (gates: readonly JudgeGate[]) => gates.map((gate) => ({ gate, question: JUDGE[gate] }));

/**
 * How many `dispatch_start` the caps on unfinished work leave room for, and why no more. Only PRs a writer opened count,
 * so no contributor's draft or PR body can stop the repository's own starts.
 */
function startRoom({ pulls, repository, wip, heldWriters }: NextFacts): { room: number; why: string } {
	if (wip === null) return { room: Number.POSITIVE_INFINITY, why: "" };
	const { maxWaitingPrs, maxOpenDrafts } = wip;
	const open = pulls.filter(
		({ sweep, pull, status }) =>
			sweep.inMergeQueue !== true &&
			(status === null || status.state === "open") &&
			(pull.head?.toLowerCase() === repository.toLowerCase() ||
				(status === null ? heldWriters.has(sweep.author ?? "") : status.author?.access === "write")),
	);
	const onPerson = ({ sweep, status, waits }: PullState) =>
		(status?.afkUnsure ?? sweep.afkUnsure ?? 0) > 0 ||
		waits.some((wait) => onMaintainer(wait) && !reviewerOutage(wait));
	const waiting = open.filter(onPerson).length;
	if (maxWaitingPrs > 0 && waiting >= maxWaitingPrs)
		return { room: 0, why: `${waiting} waiting PRs >= cap ${maxWaitingPrs}` };
	if (maxOpenDrafts === 0) return { room: Number.POSITIVE_INFINITY, why: "" };
	const drafts = open.filter(({ sweep }) => sweep.draft === true).length;
	const room = Math.max(0, maxOpenDrafts - drafts);
	const started = room > 0 ? ` + ${room} listed to start` : "";
	return { room, why: `${drafts} open drafts${started} >= cap ${maxOpenDrafts}` };
}

/**
 * One action per open PR, ready quest, and waiting quest, in
 * {@link ACTIONS} order. PRs come longest idle first, asks
 * open with the base waits that stall other quests, and starts and waits keep `quest unblocked`'s and
 * `quest waiting`'s order. Starts past the caps on unfinished work become waits.
 */
export function plan(facts: NextFacts): NextAction[] {
	const { docs, today } = facts;
	const index = treeIndex(docs);
	const byPath = new Map(docs.map((doc) => [doc.path, doc]));
	const common = (path: string | null) => ({
		pr: null,
		quest: path,
		head: null,
		idleSince: null,
		judge: [],
		waits: [],
		hosts: path === null ? null : standingHosts(index, byPath.get(path)!),
	});
	const claims = new Map(facts.claims.map((claim) => [claim.branch, claim]));

	const pulls = facts.pulls.flatMap((state): NextAction[] => {
		const { sweep, pull, status } = state;
		if (facts.only !== null && !facts.only.includes(sweep.number)) return [];
		const inBase = pull.head?.toLowerCase() === facts.repository.toLowerCase();
		const named = branchQuest(pull.branch);
		// Editing a quest's file proves nothing, since any PR may fix a link in one, so only the branch names what it carries.
		const verdict = classify(state, facts, byPath.has(named) || (inBase && SKILL_BRANCH.test(pull.branch)));
		if (verdict === null) return [];
		const { action, reasons, judge, waits, decidable } = verdict;
		const item = {
			...common(byPath.has(named) ? named : null),
			pr: sweep.url,
			head: status?.head ?? sweep.headSha ?? null,
			idleSince: status?.idleSince ?? sweep.idleSince ?? null,
			reasons,
			judge: judging(judge),
			waits: [...waits],
			...(state.shown && { status: state.shown }),
		};
		if (action === "dispatch_iterate") {
			const doc = byPath.get(named);
			// `classify` sends only a PR whose status was read to an iterate.
			const sized = iterateSize(reasons, { status: status!, recorded: state.recorded }, doc ? size(doc) : null);
			const { arm, cohort, models } = iterateWriters(
				sized,
				state.recorded?.writers ?? null,
				doc ? questRole(doc) : "code",
			);
			return [
				{ ...item, action, size: sized, arm, cohort, models: withRoutes(action, sized, { arm, cohort, models }) },
			];
		}
		if (action !== "ask_human") return [{ ...item, action }];
		return [{ ...item, action, afk: facts.afk ? (decidable ? "decide" : "hold") : null, gates: null }];
	});
	pulls.sort((a, b) => Date.parse(a.idleSince ?? "") - Date.parse(b.idleSince ?? ""));
	if (facts.only !== null) return ranked(pulls);

	const waitsOf = new Map(facts.waiting.map((quest) => [quest.path, quest.waits]));
	const start = (path: string, dependents: number, cleared: CheckedWait[]): NextAction => {
		const doc = byPath.get(path)!;
		const sized = size(doc)!;
		// A cleared start stays out of any writer A/B, whose cohorts enroll quests ready on their own.
		const role = questRole(doc);
		const writers = cleared.length
			? { role, arm: null, cohort: null, models: role === "advice" ? ADVICE[sized] : WRITERS[sized] }
			: questWriters(doc);
		const overlaps = facts.pulls
			.filter(({ sweep }) => sweep.files.includes(facts.prefix + path))
			.map(({ sweep }) => sweep.url);
		return {
			...common(path),
			action: "dispatch_start",
			reasons: [reason(cleared.length ? "cleared_wait" : "ready_quest")],
			judge: judging([
				...(cleared.length ? (["wait_cleared"] as const) : []),
				...(overlaps.length ? (["implemented_elsewhere"] as const) : []),
			]),
			waits: cleared,
			cleared: cleared.length > 0,
			overlaps,
			localHostMismatch: hostMismatch(index, doc, facts.host),
			dependents,
			size: sized,
			...writers,
			models: withRoutes("dispatch_start", sized, writers),
		};
	};
	const free = (path: string) => !claims.has(questBranch(path));
	const starts = unblocked(docs, today)
		.filter(({ path }) => free(path))
		.map(({ path, dependents }) => start(path, dependents, []));
	const listed = new Set(starts.map(({ quest }) => quest));
	const dependents = new Map(facts.waiting.map((quest) => [quest.path, quest.dependents]));
	for (const path of ready(docs, today)) {
		if (listed.has(path) || !free(path)) continue;
		const doc = byPath.get(path)!;
		// The base's own reading of the waits decides, so a wait the check lost never reads as cleared.
		const checked = [doc, ...index.ancestors(path)].flatMap((each) => waitsOf.get(each.path) ?? []);
		if (standingWaits(index, doc).length === checked.length && !checked.some(onMaintainer) && staleWaits(checked))
			starts.push(start(path, dependents.get(path) ?? 0, checked));
	}
	const starting = new Set(starts.map(({ quest }) => quest));

	const { room, why } = startRoom(facts);
	const capped = starts.splice(room).map(
		// Its gates come back with its start, so nobody verifies or starts it from the wait.
		({ quest, waits }): NextAction => ({
			...common(quest),
			action: "wait",
			reasons: [reason("wip_capped", why)],
			waits,
		}),
	);

	const quests = facts.waiting
		.filter(({ path }) => path !== null && !starting.has(path) && free(path))
		.map(({ path, waits, gates }): NextAction => {
			const maintainer = waits.filter(onMaintainer);
			const item = { ...common(path), waits };
			if (maintainer.length === 0)
				return { ...item, action: "wait", reasons: [reason("outside_wait")], judge: judging(["wait_cleared"]) };
			const decide = maintainer.every((wait) => wait.kind === "decision");
			return {
				...item,
				action: "ask_human",
				reasons: [reason("maintainer_wait")],
				afk: facts.afk ? (decide ? "decide" : "hold") : null,
				gates,
			};
		});
	const stalling = (item: NextAction) =>
		item.action === "ask_human" && item.gates !== null && item.gates.alone + item.gates.jointly > 0;
	const claimed = facts.claims
		.filter(({ branch, url }) => url === null && byPath.has(branchQuest(branch)))
		.map(({ branch }): NextAction => {
			return { ...common(branchQuest(branch)), action: "wait", reasons: [reason("claim_without_pr", branch)] };
		});
	const all: NextAction[] = [
		...quests.filter(stalling),
		...pulls,
		...starts,
		...capped,
		...quests.filter((item) => !stalling(item)),
		...claimed,
	];
	return ranked(all);
}

/** `items` in {@link ACTIONS} order. */
const ranked = (items: readonly NextAction[]) =>
	ACTIONS.flatMap((action) => items.filter((item) => item.action === action));
