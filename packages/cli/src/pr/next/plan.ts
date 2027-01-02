// `quest next`: what a coordinator does next. `gather` reads the open PRs, quests, and waits once, then `plan` sorts each
// into one typed action. `plan` is a pure function of those facts: it decides every gate a program can, and names the
// rest under `judge` for the coordinator. Nothing here writes.

import {
	branchQuest,
	hostMismatch,
	questBranch,
	questRole,
	type Size,
	size,
	standingHosts,
	treeIndex,
} from "@kixel-ai/quest-core/doc";
import { protectedPathReason } from "@kixel-ai/quest-core/paths";
import { recordedSize } from "@kixel-ai/quest-core/pr-body";
import { staleWaits } from "@kixel-ai/quest-core/pr-policy";
import { ready } from "@kixel-ai/quest-core/ready";
import { type CheckedWait, unblocked } from "@kixel-ai/quest-core/unblocked";
import { isPhysicalWait, onMaintainer, standingWaits } from "@kixel-ai/quest-core/waiting";
import type { PullProgress } from "@kixel-ai/quest-protocol/pr-state";
import { leavesFindings } from "../../review/hydrate";
import { DEFAULT_SIZE, higher, ladders, questWriters } from "../../review/models";
import { postedLevel } from "../../review/size";
import type { TwoSeats } from "../fleet";
import { iterateWriters } from "../writers";
import { ACTIONS, JUDGE, type JudgeGate, type NextAction, reason } from "./action";
import { classify } from "./classify";
import type { NextFacts } from "./gather";
import { iterateSize, withRoutes } from "./route";

/** Branches quest's own skills and commands open, which their skill or quest already covers. */
const SKILL_BRANCH = /^(?:quest-[a-z]+|retire)\//;

/** A dispatch's {@link TwoSeats}: a contributor's PR, or a base that guards every review. */
const seated = (guard: string | null | undefined, contributor = false): { twoSeats?: TwoSeats } => {
	if (contributor) return { twoSeats: { why: "for a contributor's PR", contributor } };
	return guard ? { twoSeats: { why: `since ${guard}`, contributor } } : {};
};

/**
 * The review level resolved from metadata `quest next` reads without a PR checkout, matching `review/size.ts`'s
 * non-lowering invariant: the highest of `## Models` and the target base's quest size (`DEFAULT_SIZE` when neither is
 * set), floored by any prior reviewed level. Diff-only `plannedSize()` floors are enforced locally by `quest review`.
 */
function prReviewSize(body: string, docSize: Size | null, progress: PullProgress | null): Size {
	const sizes = [recordedSize(body), docSize].filter((each): each is Size => each !== null);
	const base = sizes.length > 0 ? sizes.reduce(higher) : DEFAULT_SIZE;
	const posted = postedLevel(progress);
	return posted === null ? base : higher(base, posted);
}

const judging = (gates: readonly JudgeGate[]) => gates.map((gate) => ({ gate, question: JUDGE[gate] }));

/**
 * One action per open PR, ready quest, and waiting quest, in
 * {@link ACTIONS} order. PRs come longest idle first, asks
 * open with the base waits that stall other quests, and starts and waits keep `quest unblocked`'s and
 * `quest waiting`'s order.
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
		// The body used for triage can be newer than the separate status read.
		const shown =
			state.shown?.decisions === "clear" && reasons.some(({ code }) => code === "decisions_pending")
				? { ...state.shown, decisions: "pending" as const }
				: state.shown;
		const item = {
			...common(byPath.has(named) ? named : null),
			pr: sweep.url,
			head: status?.head ?? sweep.headSha ?? null,
			idleSince: status?.idleSince ?? sweep.idleSince ?? null,
			reasons,
			judge: judging(judge),
			waits: [...waits],
			...(shown && { status: shown }),
		};
		if (action === "wait" && reasons[0]?.code === "held") {
			// Use the snapshot that decided the wait. A draft's last activity is no acquisition time.
			const label = status ? (status.holds[0]?.label ?? null) : (sweep.hold ?? null);
			const holder = (status ?? sweep).holder;
			const author = status ? status.author?.login : sweep.author;
			const hold = {
				label,
				owner: holder?.owner ?? (label === null ? (author ?? null) : null),
				session: holder?.session ?? null,
				takenAt: status ? (status.holds[0]?.takenAt ?? null) : (sweep.holdTakenAt ?? null),
				starterHold: label === null,
			};
			return [{ ...item, action, hold }];
		}
		const files = state.unswept?.length ? [...sweep.files, ...state.unswept] : sweep.files;
		const protectedGuard =
			state.protectedPath ??
			(state.unswept === null ? "its changed files could not all be listed" : protectedPathReason(files));
		const seats = seated(protectedGuard ?? state.reviewGuard, status?.author?.access !== "write");
		const doc = byPath.get(named);
		const docSize = state.baseQuestSize !== undefined ? state.baseQuestSize : doc ? size(doc) : null;
		if (action === "dispatch_review") {
			// This session runs /quest-review. Keep the review ladder so Neon still covers review-only fallbacks.
			const sized = prReviewSize(pull.body, docSize, state.recorded?.progress ?? null);
			const route = { arm: null, cohort: null, models: ladders().reviews[sized].models };
			// No session edits a contributor's PR or answers its findings, so its review is read-only anywhere.
			const answers = status?.author?.access === "write" && state.recorded !== null;
			const needsEdits =
				reasons.some(({ code }) => code === "cleared_wait" || code === "decisions_pending") ||
				(answers && leavesFindings(state.recorded!.progress));
			return [
				{ ...item, action, needsEdits, size: sized, ...route, models: withRoutes(action, sized, route), ...seats },
			];
		}
		if (action === "dispatch_iterate") {
			// `classify` sends only a PR whose status was read to an iterate.
			const sized = iterateSize(reasons, { status: status!, recorded: state.recorded }, docSize);
			const reviewSize = prReviewSize(pull.body, docSize, state.recorded?.progress ?? null);
			const role = doc ? questRole(doc) : "code";
			const writer = state.recorded?.writers;
			const { arm, cohort, models } = iterateWriters(sized, writer ?? null, role);
			return [
				{
					...item,
					action,
					size: sized,
					reviewSize,
					role,
					...(role === "code" &&
						writer?.arm &&
						writer.cohort && { writer: { arm: writer.arm, cohort: writer.cohort } }),
					arm,
					cohort,
					models: withRoutes(action, sized, { arm, cohort, models }),
					...seats,
				},
			];
		}
		if (action === "decide") return [{ ...item, action, gates: null }];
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
		const writers = questWriters(doc, cleared.length === 0);
		const overlaps = facts.pulls
			.filter(({ sweep }) => sweep.files.includes(facts.prefix + path))
			.map(({ sweep }) => sweep.url);
		return {
			...common(path),
			action: "dispatch_start",
			// Its PR opens into the default branch.
			...seated(facts.reviewGuard),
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

	const quests = facts.waiting
		.filter(({ path }) => path !== null && !starting.has(path) && free(path))
		.map(({ path, waits, gates }): NextAction => {
			const maintainer = waits.filter(onMaintainer);
			const item = { ...common(path), waits };
			if (maintainer.length === 0)
				return { ...item, action: "wait", reasons: [reason("outside_wait")], judge: judging(["wait_cleared"]) };
			if (facts.push && facts.orchestratorDecisions && !maintainer.some(isPhysicalWait))
				return { ...item, action: "decide", reasons: [reason("maintainer_wait")], gates };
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
		(item.action === "ask_human" || item.action === "decide") &&
		item.gates !== null &&
		item.gates.alone + item.gates.jointly > 0;
	const claimed = facts.claims
		.filter(({ branch, url }) => url === null && byPath.has(branchQuest(branch)))
		.map(({ branch }): NextAction => {
			return { ...common(branchQuest(branch)), action: "wait", reasons: [reason("claim_without_pr", branch)] };
		});
	const all: NextAction[] = [
		...quests.filter(stalling),
		...pulls,
		...starts,
		...quests.filter((item) => !stalling(item)),
		...claimed,
	];
	return ranked(all);
}

/** `items` in {@link ACTIONS} order. */
const ranked = (items: readonly NextAction[]) =>
	ACTIONS.flatMap((action) => items.filter((item) => item.action === action));
