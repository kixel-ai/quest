// The gates on one open PR, and the action they leave.

import { refused as causedByRefused } from "@kixel-ai/quest-core/caused";
import { branchQuest } from "@kixel-ai/quest-core/doc";
import { AWAITING_PICK_LABEL } from "@kixel-ai/quest-core/hold";
import { reviewerOutage } from "@kixel-ai/quest-core/idle";
import { type Decider, decisions, sectionText, settlesReview } from "@kixel-ai/quest-core/pr-body";
import type { CheckedWait } from "@kixel-ai/quest-core/unblocked";
import { onMaintainer } from "@kixel-ai/quest-core/waiting";
import { QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import { PARKING, PLANNING, supersededDraft } from "../routine";
import { type ActionKind, type JudgeGate, type Reason, reason } from "./action";
import { brokenChecks, reporter } from "./checks";
import type { NextFacts, PullState } from "./gather";
import { reviewed } from "./route";

/**
 * The `## Decisions` labels that leave a choice on a `quest-plan/*` or `quest-import/*` PR unpicked, so it asks. Whether
 * an unflagged `Triage:` pick counts as settled is the maintainer's open question; it does today, and adding `triage`
 * here makes those PRs ask.
 */
const UNPICKED: Decider[] = ["agent", "afk", "afk-unsure"];

/** Whether `body` records a choice an agent took, which a planning PR leaves to the maintainer. */
export const unpicked = (body: string): boolean => decided(body, UNPICKED);

/**
 * Whether `body`'s `## Review` lists a decision a review flagged. A pass from another clone does not know what the PR's
 * earlier rounds flagged, so this counts beside its status.
 */
export const flagsReview = (body: string): boolean => (sectionText(body, "Review") ?? "").trim() !== "";
/** Documentation no quest needs to plan, unlike instructions agents load. */
const DOCUMENT = /^(?:docs\/(?!(?:.*\/)?(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$).+|README)\.md$/;
const RELEASE_BRANCH = /^release-plz-/;
/** Paths whose every edit takes a new review, trivial or not. */
const WORKFLOWS = /^\.github\/(?:workflows|actions)\//;

/** Landing stops a person made, which end the merge pick. */
export const MANUAL = ["manual", "manually_disabled"];
/** Landing stops whose cause the PR's own state shows, so one it no longer shows is over. */
const SHOWN = [
	"afk_unsure",
	"caused_by",
	"changes_requested",
	"merge_conflict",
	"security_pass",
	"unanswered_signal",
	"unresolved_conversations",
	"unreviewed",
];
/** Landing stops an iterate repairs. */
const REPAIRS = [
	"merge_conflict",
	"failed_checks",
	"checks_timed_out",
	"unanswered_signal",
	"changes_requested",
	"unresolved_conversations",
];

/** How long a draft blocked on a person or an outside party stays open before its quest takes it back, by maintainer decision. */
const PARK_AFTER_MS = 7 * 86_400_000;

/** Whether `body`'s `## Decisions` has an item by one of `deciders`. */
const decided = (body: string, deciders: readonly Decider[]): boolean =>
	decisions(body).some(({ by }) => by !== null && deciders.includes(by));

/** What `classify` decides about a PR; `plan` adds what names it. */
interface Verdict {
	action: Exclude<ActionKind, "rotate" | "dispatch_start">;
	reasons: Reason[];
	judge?: JudgeGate[];
	waits?: CheckedWait[];
	/** Whether `/quest-afk` may decide an `ask_human` itself. */
	decidable?: boolean;
}

/** The action for one open PR, or null for one that closed since the sweep. */
export function classify(state: PullState, facts: NextFacts, tracked: boolean): Verdict | null {
	const { sweep, pull, status, waits } = state;
	const { body } = pull;
	if (status === null) {
		if (sweep.inMergeQueue) return { action: "wait", reasons: [reason("queued")] };
		const since =
			sweep.hold == null ? `draft, last active ${sweep.idleSince}` : `${sweep.hold} since ${sweep.holdTakenAt}`;
		return { action: "wait", reasons: [reason("held", since)], judge: ["stale_hold"] };
	}
	if (status.state !== "open") return null;
	if (status.head !== sweep.headSha)
		return { action: "wait", reasons: [reason("head_moved", `now ${status.head}; run quest next again`)] };

	const broken = brokenChecks(status);
	const findings = status.checks.failing.some((check) => check.name === REVIEW_CONTEXT);
	const conflicting = status.mergeable === "conflicting";
	// Auto-merge stays on through a conflict, a failed required check, and a push, none of which it lands.
	const moved = status.autoMerge !== null && status.autoMerge.head !== null && status.autoMerge.head !== status.head;
	const armed =
		status.autoMerge !== null &&
		!moved &&
		!conflicting &&
		!status.checks.failing.some((check) => check.required && check.name !== QUEUE_CHECK);
	if (status.mergeQueue !== null || armed) return { action: "wait", reasons: [reason("queued")] };

	const abandoned = status.idleReason === "abandoned";
	if (!abandoned && (status.holds.length > 0 || status.starterHold !== null)) {
		const [hold] = status.holds;
		const since = hold
			? `${hold.label}, ${hold.age ?? "unknown age"}`
			: `draft, last active ${status.starterHold!.age}`;
		return { action: "wait", reasons: [reason("held", since)], judge: ["stale_hold"] };
	}

	const threads = state.resolvesThreads ? status.threads : [];
	const faults = [
		...(conflicting ? [reason("conflict")] : []),
		...(broken.length ? [reason("failed_checks", broken.map((check) => check.name).join(", "))] : []),
		...(findings ? [reason("open_findings")] : []),
		...status.signals.map((signal) => reason("signal", `${signal.kind} ${signal.url}`)),
		...(threads.length ? [reason("unresolved_threads", threads.map((thread) => thread.url).join(" "))] : []),
	];
	const record = status.reviewRecord;
	const passed = record?.localReview ? record.state : null;
	const counted = reviewed(status);
	// A review may count that this read could not check, so a new one could be a needless round.
	const unread = counted ? null : (status.reviewUnread ?? null);
	const documents = sweep.files.length > 0 && sweep.files.every((path) => DOCUMENT.test(path));
	const untracked: JudgeGate[] = tracked || documents || status.securityPassExempt ? [] : ["untracked_feature"];

	// `idleReason` names a wait or an ended hold ahead of a lock.
	const locked = status.locked === true || status.idleReason === "locked";
	const writer = status.author?.access === "write";
	const own = !facts.push && status.author?.login.toLowerCase() === facts.viewer.toLowerCase();
	if (!facts.push && !own) return { action: "wait", reasons: [reason("no_write_access")] };
	if (!writer && !own && !status.securityPassExempt) {
		// Nothing in an untrusted body counts, and only a read-only review may touch the head until a writer takes it over.
		if (locked) return { action: "ask_human", reasons: [reason("review_lock"), ...faults] };
		if (status.securityPass === "failed")
			return { action: "ask_human", reasons: [reason("security_pass_failed"), ...faults] };
		if (status.securityPass !== "clear")
			return {
				action: "dispatch_review",
				reasons: [reason("security_pass", status.securityPass ?? "missing")],
				judge: untracked,
			};
		if (unread !== null && !findings) return { action: "wait", reasons: [reason("review_unverified", unread)] };
		if (!counted && !findings)
			return { action: "dispatch_review", reasons: [reason("missing_review")], judge: untracked };
		return { action: "ask_human", reasons: [reason("contributor_pick"), ...faults], judge: untracked };
	}

	const planning = PLANNING.test(pull.branch);
	// Neither kind is routine from an author who cannot push.
	const routine = writer ? state.routine : null;
	const parks = routine === "park";
	// `/quest-afk` settles an online reviewer's lock once, recorded as `AFK (unsure)`; a second is the user's.
	const unsure = status.afkUnsure ?? 0;
	if (locked)
		return { action: "ask_human", reasons: [reason("review_lock"), ...faults], waits, decidable: unsure === 0 };
	// Ahead of its waits, since `/quest-afk` may decide those.
	if (findings && state.stall !== null)
		return { action: "ask_human", reasons: [reason("review_stall", state.stall), ...faults], waits, decidable: false };
	if (abandoned)
		return { action: "dispatch_iterate", reasons: [reason("abandoned_hold"), ...faults], judge: untracked, waits };

	if (waits.length > 0) {
		const others = waits.filter((wait) => !reviewerOutage(wait));
		const parked = writer && others.length > 0 ? parking(state, others, facts) : null;
		if (parked !== null) return { ...parked, reasons: [...parked.reasons, ...faults], waits };
		const maintainer = others.filter(onMaintainer);
		if (maintainer.length > 0)
			return {
				action: "ask_human",
				reasons: [reason("maintainer_wait"), ...faults],
				waits,
				decidable: maintainer.every((wait) => wait.kind === "decision"),
			};
		if (others.length === 0)
			return { action: "wait", reasons: [reason("reviewer_outage"), ...faults], judge: ["wait_cleared"], waits };
		return stale(others)
			? {
					action: "dispatch_iterate",
					reasons: [reason("cleared_wait"), ...faults],
					judge: ["wait_cleared", ...untracked],
					waits,
				}
			: { action: "wait", reasons: [reason("outside_wait"), ...faults], judge: ["wait_cleared"], waits };
	}

	const requested = status.reviewDecision === "changes_requested";
	if (faults.length > 0 || (requested && status.threads.length > 0))
		return {
			action: "dispatch_iterate",
			reasons: [
				...faults,
				...(requested ? [reason("changes_requested")] : []),
				...(counted ? [] : [unread === null ? reason("missing_review") : reason("review_unverified", unread)]),
			],
			judge: untracked,
		};
	if (requested) return { action: "ask_human", reasons: [reason("changes_requested", "every finding is settled")] };

	const pending = status.checks.pending.filter((check) => check.required);
	if (pending.length)
		return { action: "wait", reasons: [reason("checks_pending", pending.map((check) => check.name).join(", "))] };
	const expected = status.checks.expected
		.filter((check) => check.required)
		.map(({ name }) => ({ name, runs: reporter(name, state.workflows, { base: sweep.base!, branch: pull.branch }) }));
	const unreported = expected.filter((check) => check.runs === "pull");
	if (unreported.length)
		return { action: "wait", reasons: [reason("checks_unreported", unreported.map((check) => check.name).join(", "))] };

	if (own) {
		// The author records the head a local review passed, since they cannot attest it upstream.
		return sectionText(body, "Validation")?.includes(status.head)
			? { action: "wait", reasons: [reason("writer_steps")] }
			: { action: "dispatch_review", reasons: [reason("missing_review")] };
	}
	if (unread !== null && !parks) return { action: "wait", reasons: [reason("review_unverified", unread)] };
	const edits = passed === "stale" && !parks;
	if (!counted && !edits && !parks)
		return { action: "dispatch_review", reasons: [reason("missing_review")], judge: untracked };
	if (edits && (!writer || sweep.files.some((path) => WORKFLOWS.test(path))))
		return { action: "dispatch_review", reasons: [reason("stale_review", record!.head)], judge: untracked };

	if (unsure > 0) return { action: "ask_human", reasons: [reason("afk_unsure", String(unsure))] };
	const listed = writer && flagsReview(body);
	const flagged = (status.decisions !== "clear" && !parks) || listed;
	if (planning && ((flagged && !decided(body, ["maintainer"])) || unpicked(body)))
		return { action: "ask_human", reasons: [reason("unsettled_choices")] };
	if (flagged && !writer) return { action: "ask_human", reasons: [reason("decisions_pending")] };
	if (flagged) {
		if (!listed)
			return {
				action: "dispatch_review",
				reasons: [reason("decisions_pending", "## Review names none")],
				judge: untracked,
			};
		if (!decided(body, ["maintainer"])) return { action: "ask_human", reasons: [reason("decisions_pending")] };
	}
	const culprit = causedByRefused(body);
	if (culprit !== null)
		return { action: "dispatch_iterate", reasons: [reason("caused_by", culprit)], judge: untracked };
	if (RELEASE_BRANCH.test(pull.branch)) return { action: "ask_human", reasons: [reason("release")] };

	const stopped = status.landingStopped;
	const manual = stopped !== null && MANUAL.includes(stopped.reason);
	const detail = stopped === null ? null : `${stopped.reason} by ${stopped.actor} at ${stopped.at}`;
	// Any activity since a stop, even a comment, may answer it, so a later candidate still asks.
	if (stopped !== null && Date.parse(status.idleSince!) <= Date.parse(stopped.at)) {
		if (manual) return { action: "ask_human", reasons: [reason("manual_dequeue", detail)] };
		if (REPAIRS.includes(stopped.reason))
			return { action: "dispatch_iterate", reasons: [reason("landing_stopped", detail)], judge: untracked };
		if (stopped.reason === "unreviewed" || stopped.reason === "security_pass")
			return { action: "dispatch_review", reasons: [reason("landing_stopped", detail)], judge: untracked };
		// The body check above already cleared these two.
		if (stopped.reason !== "caused_by" && stopped.reason !== "afk_unsure")
			return { action: "ask_human", reasons: [reason("landing_stopped", detail)] };
	}
	if (status.mergeable !== "mergeable")
		return { action: "wait", reasons: [reason("mergeability_unknown", "run quest next again")] };
	// Only a person's pick lands these, and whoever picks still settles every gate a candidate leaves to judge.
	const picks = [
		...(state.optOut === null ? [] : [reason("auto_merge_off", state.optOut)]),
		...(status.awaitingPick ? [reason("awaiting_pick", AWAITING_PICK_LABEL)] : []),
	];
	const unanswered =
		stopped === null || SHOWN.includes(stopped.reason)
			? []
			: ([manual ? "manual_dequeue" : "landing_stopped"] as const);
	return {
		action: picks.length > 0 ? "ask_human" : "merge_candidate",
		reasons: [
			...(picks.length > 0
				? picks
				: [reason("gates_passed", moved ? `auto-merge is on ${status.autoMerge!.head}; disable it first` : null)]),
			...unanswered.map((code) => reason(code, detail)),
		],
		judge: [
			"plan_override",
			"pivot",
			"trust_boundary",
			"irreversible",
			...untracked,
			...(planning && routine !== "plan" ? (["plan_choices"] as const) : []),
			...(flagged && !settlesReview(body) ? (["flagged_decisions"] as const) : []),
			...(edits ? (["trivial_edits"] as const) : []),
			...(expected.some((check) => check.runs === "unknown") ? (["queue_only_checks"] as const) : []),
			...unanswered,
		],
	};
}

/**
 * What to do with a writer's draft on a base quest that `waits`, none a decision, have blocked for over a week: park it,
 * or wait for the PR already parking it. A rerun finishes that PR when it is a draft, which an interrupted park leaves,
 * or pins an older head. Null for any other.
 */
function parking({ sweep, pull, status, parkable }: PullState, waits: CheckedWait[], facts: NextFacts): Verdict | null {
	const inBase = (head: string | null) => head?.toLowerCase() === facts.repository.toLowerCase();
	const claims = inBase(pull.head) && facts.docs.some(({ path }) => path === branchQuest(pull.branch));
	if (!status!.draft || !claims || !pull.branch.startsWith("quest/")) return null;
	const by = facts.pulls.find(
		(other) =>
			PARKING.test(other.pull.branch) &&
			inBase(other.pull.head) &&
			supersededDraft(other.pull.body)?.number === sweep.number,
	);
	if (stale(waits) || waits.some((wait) => wait.kind !== "action" && onMaintainer(wait))) return null;
	if (by !== undefined && !by.sweep.draft && supersededDraft(by.pull.body)!.head === status!.head)
		return { action: "wait", reasons: [reason("parking", by.sweep.url)] };
	const idle = facts.now - Date.parse(status!.idleSince!);
	if (!parkable || (by === undefined && idle <= PARK_AFTER_MS)) return null;
	return {
		action: "dispatch_iterate",
		reasons: [reason("stale_blocked_draft", `quest pr park ${sweep.url}`)],
	};
}

/** Whether every one of `waits` names a reference that went stale: a sign to verify it, never proof that it cleared. */
export const stale = (waits: readonly CheckedWait[]) => waits.every((wait) => (wait.evidence ?? []).length > 0);
