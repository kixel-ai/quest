// The gates on one open PR, and the action they leave.

import { branchQuest } from "@kixel-ai/quest-core/doc";
import { reviewerOutage } from "@kixel-ai/quest-core/idle";
import {
	armedElsewhere,
	evaluatePr,
	questDropReason,
	staleWaits,
	type TriageFacts,
	type TriageVerdict,
	titlePolicy,
} from "@kixel-ai/quest-core/pr-policy";
import { onMaintainer } from "@kixel-ai/quest-core/waiting";
import { PARKING, supersededDraft } from "../routine";
import { type Reason, reason } from "./action";
import { expectedPrWorkflows, expectsPrChecks, reporter } from "./checks";
import type { NextFacts, PullState } from "./gather";

/** How long a draft blocked on a person or an outside party stays open before its quest takes it back, by maintainer decision. */
const PARK_AFTER_MS = 7 * 86_400_000;

/** What `classify` decides about a PR; `plan` adds what names it. */
type Verdict = Omit<TriageVerdict, "blockers" | "idleReason"> & { reasons: Reason[] };

/** The action for one open PR as {@link evaluatePr} triages it, or null for one that closed since the sweep. */
export function classify(state: PullState, facts: NextFacts, tracked: boolean): Verdict | null {
	const { sweep, pull, status, waits } = state;
	// The sweep settled it with the same policy, so nothing more was read.
	if (status === null) {
		const wait: Verdict = { action: "wait", judge: [], waits: [], decidable: false, reasons: [reason("queued")] };
		if (sweep.inMergeQueue) return wait;
		const since =
			sweep.hold == null ? `draft, last active ${sweep.idleSince}` : `${sweep.hold} since ${sweep.holdTakenAt}`;
		return { ...wait, reasons: [reason("held", since)] };
	}
	if (status.state !== "open") return null;
	const files = state.unswept?.length ? [...sweep.files, ...state.unswept] : sweep.files;
	const knownFiles = state.unswept === null ? null : files;
	const fork = pull.head?.toLowerCase() !== facts.repository.toLowerCase();
	const prFilter = { base: sweep.base!, branch: pull.branch, fork, files: knownFiles };
	const reportedSet = state.reportedWorkflows === undefined ? undefined : new Set(state.reportedWorkflows);
	const unreportedWorkflows =
		state.workflowFiles !== undefined && reportedSet !== undefined
			? expectedPrWorkflows(state.workflowFiles, prFilter).filter((path) => !reportedSet.has(path))
			: undefined;
	const verdict = evaluatePr(
		{
			...status,
			// The sweep, the body, and the status are separate reads, and only one head's facts decide together.
			picked: status.head === sweep.headSha ? pull.sha! : sweep.headSha!,
			// `idleReason` names an ended hold ahead of all else, and otherwise a wait ahead of a lock.
			abandoned: status.idleReason === "abandoned",
			locked: status.locked === true || status.idleReason === "locked",
			branch: pull.branch,
			body: pull.body,
			title: pull.title,
			titlePolicy: titlePolicy(state.conventionalTitles ?? null, {
				branch: pull.branch,
				inBase: !fork,
				bot: status.securityPassExempt,
			}),
			landPick: state.landPick,
			exempt: state.exempt,
			files,
			...(state.unswept === null && { agentRules: "its changed files could not all be listed" }),
			protectedPath:
				state.protectedPath ?? (state.unswept === null ? "its changed files could not all be listed" : null),
			questDrop: questDropReason(
				state.changes ?? Object.entries(sweep.changes).map(([path, change]) => ({ path, change })),
				pull.branch,
			),
			destructiveMigration: state.destructiveMigration,
			repoDecisions: state.repoDecisions,
			waits,
			checks: {
				...status.checks,
				expected: status.checks.expected.map((check) => ({
					...check,
					runs: check.required ? reporter(check.name, state.workflows, prFilter) : "unknown",
				})),
			},
			queued: state.queued ?? false,
			gated: state.gated ?? false,
			...(unreportedWorkflows !== undefined
				? { unreportedWorkflows }
				: { expectsPrChecks: expectsPrChecks(state.workflows, prFilter) }),
			resolvesThreads: state.resolvesThreads,
			optOut: state.optOut,
			orchestratorDecisions: state.orchestratorDecisions ?? false,
			routine: state.routine,
			tracked,
			viewer: { login: facts.viewer, push: facts.push },
			stall: state.stall,
			parking: parking(state, facts),
		},
		"triage",
	);
	const armedNote = armedElsewhere(status) ? `auto-merge is on ${status.autoMerge!.head}; disable it first` : null;
	const passed = verdict.action === "merge_candidate" ? [reason("gates_passed", armedNote)] : [];
	const blockers =
		(verdict.action === "ask_human" || verdict.action === "decide") && armedNote !== null
			? verdict.blockers.map((item, index) =>
					index === 0 ? { ...item, detail: item.detail === null ? armedNote : `${item.detail}; ${armedNote}` } : item,
				)
			: verdict.blockers;
	const activity =
		state.activityUnlisted && verdict.action !== "merge_candidate"
			? [reason("ask_first", "GitHub has not listed this bot push in branch activity yet; retry after it is indexed")]
			: [];
	return { ...verdict, reasons: [...passed, ...blockers, ...activity] };
}

/**
 * What to do with a writer's draft on a base quest that `waits`, none a decision, have blocked for over a week: park it,
 * or wait for the PR already parking it. A rerun finishes that PR when it is a draft, which an interrupted park leaves,
 * or pins an older head. Null for any other.
 */
function parking({ sweep, pull, status, waits: all, parkable }: PullState, facts: NextFacts): TriageFacts["parking"] {
	const waits = all.filter((wait) => !reviewerOutage(wait));
	if (waits.length === 0) return null;
	const inBase = (head: string | null) => head?.toLowerCase() === facts.repository.toLowerCase();
	const claims = inBase(pull.head) && facts.docs.some(({ path }) => path === branchQuest(pull.branch));
	if (!status!.draft || !claims || !pull.branch.startsWith("quest/")) return null;
	const by = facts.pulls.find(
		(other) =>
			PARKING.test(other.pull.branch) &&
			inBase(other.pull.head) &&
			supersededDraft(other.pull.body)?.number === sweep.number,
	);
	if (staleWaits(waits) || waits.some((wait) => wait.kind !== "action" && onMaintainer(wait))) return null;
	if (by !== undefined && !by.sweep.draft && supersededDraft(by.pull.body)!.head === status!.head)
		return { code: "parking", detail: by.sweep.url };
	const idle = facts.now - Date.parse(status!.idleSince!);
	if (!parkable || (by === undefined && idle <= PARK_AFTER_MS)) return null;
	return { code: "stale_blocked_draft", detail: `quest pr park ${sweep.url}` };
}
