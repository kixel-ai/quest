// `quest next`: what a coordinator does next. It reads the open PRs, quests, and waits once, then `plan` sorts each into
// one typed action. `plan` is a pure function of those facts: it decides every gate a program can, and names the rest
// under `judge` for the coordinator. Nothing here writes.

import {
	ancestors,
	branchQuest,
	type CheckedWait,
	refused as causedByRefused,
	type Doc,
	type Gate,
	handedBack,
	hosts,
	type OpenPull,
	onMaintainer,
	type PullFiles,
	type QuestRole,
	questBranch,
	questRole,
	ready,
	reviewerOutage,
	type Size,
	type Status,
	section,
	sectionItems,
	size,
	standingWaits,
	unblocked,
	type WaitingQuest,
} from "@kixel-ai/quest-core";
import { openPullRequests } from "@kixel-ai/quest-github/claims";
import { object, requirements } from "@kixel-ai/quest-github/client";
import { openPullFiles } from "@kixel-ai/quest-github/files";
import { QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import { ADVICE, type Arm, type Model, questWriters, WRITERS } from "../review/models";
import { git } from "../sys/git";
import { isCachedRunawaySession } from "../telemetry/health";
import { routeLine } from "../telemetry/route-command";
import { type ClaimDependencies, held, type Upstream, upstreamTip } from "./claims";
import type { Fleet } from "./fleet";
import { checkWaits } from "./liveness";
import { compactions, currentSession } from "./loop";

/** The parts of the `Bun` global used here; Bun's own types clash with Node's. */
declare const Bun: {
	YAML: { parse(text: string): unknown };
	Glob: new (pattern: string) => { match(path: string): boolean };
};

/** What a coordinator can do, in the order `quest next` lists them. */
export const ACTIONS = [
	"rotate",
	"merge_candidate",
	"dispatch_iterate",
	"dispatch_review",
	"ask_human",
	"dispatch_start",
	"wait",
] as const;
export type ActionKind = (typeof ACTIONS)[number];

/** Each gate `quest next` cannot decide, as the question the coordinator settles before acting. */
export const JUDGE = {
	plan_override: "Does it override a settled plan or Goal that no recorded decision covers?",
	pivot: "Does it make a major architecture, public API, or wire format pivot?",
	trust_boundary: "Does it widen a trust boundary, such as CODEOWNERS, a merge gate, or a workflow's permissions?",
	irreversible: "Does landing it cut a release or destroy production data or schema?",
	untracked_feature:
		"No base quest covers it: is it more than a clear bug, test, or docs fix, with no maintainer pick?",
	plan_choices: "Was every kept quest and choice in it picked, as Merge picks requires?",
	flagged_decisions: "Does a Maintainer: or Advisor: entry in ## Decisions settle each item in ## Review?",
	trivial_edits:
		"Is every commit since the reviewed head trivial, as /quest-merge defines it? If not, run /quest-review.",
	queue_only_checks: "Do the workflow triggers show that each unreported required check runs only on queue candidates?",
	landing_stopped: "Did a push or rerun since the queue dropped it fix why? If not, run /quest-iterate.",
	manual_dequeue: "Did the maintainer take it out of the queue? If so, it needs their new pick.",
	reserved_decision: "Do Advisor & review locks reserve this decision for the user? If so, ask instead.",
	wait_cleared: "Has the whole condition cleared? Evidence shows only that a reference went stale.",
	stale_hold: "Is the hold stale (ask before taking it over), or your own delegate's finished draft?",
	implemented_elsewhere: "Does an open PR that changes this quest's file already implement it?",
} as const;
export type JudgeGate = keyof typeof JUDGE;

/** Why an item got its action. */
export type ReasonCode =
	| "abandoned_hold"
	| "advisor_drop"
	| "afk_unsure"
	| "caused_by"
	| "changes_requested"
	| "checks_pending"
	| "checks_unreported"
	| "claim_without_pr"
	| "cleared_wait"
	| "compacted"
	| "conflict"
	| "contributor_pick"
	| "decisions_pending"
	| "failed_checks"
	| "gates_passed"
	| "head_moved"
	| "held"
	| "landing_stopped"
	| "maintainer_decision"
	| "maintainer_wait"
	| "manual_dequeue"
	| "mergeability_unknown"
	| "missing_review"
	| "no_write_access"
	| "open_findings"
	| "outside_wait"
	| "queued"
	| "ready_quest"
	| "release"
	| "review_lock"
	| "review_unverified"
	| "reviewer_outage"
	| "runaway"
	| "security_pass"
	| "security_pass_failed"
	| "signal"
	| "stale_review"
	| "unresolved_threads"
	| "unsettled_choices"
	| "writer_steps";

export interface Reason {
	code: ReasonCode;
	/** What was seen, such as the failed checks' names. */
	detail: string | null;
}

interface Common {
	/** The PR's URL, or null for a quest without one or a `rotate`. */
	pr: string | null;
	/** The base quest it is or carries. */
	quest: string | null;
	/** The PR head this was decided on, which `quest merge --land` takes. */
	head: string | null;
	idleSince: string | null;
	/** Why, most pressing first; never empty. */
	reasons: Reason[];
	/** The gates left to the coordinator; settle each before acting. */
	judge: { gate: JudgeGate; question: string }[];
	/** The `## Waiting` items behind it, with any evidence that a reference went stale. */
	waits: CheckedWait[];
	/** The base quest's `## Hosts`, or null without one. */
	hosts: ReturnType<typeof hosts> | null;
	/** With `--hosts`, where a `dispatch_*` action may run, best first. */
	fleet?: Fleet;
}

/** One entry that can start a quest, with the command its session records the routing with. */
export interface RoutedModel extends Model {
	routeCommand: string;
}

/** One thing to do next. */
export type NextAction = Common &
	(
		| { action: "rotate" | "merge_candidate" | "dispatch_iterate" | "dispatch_review" | "wait" }
		| {
				action: "ask_human";
				/**
				 * With `--afk`, whether `/quest-afk` may `decide` it by taking the recommended option, or must `hold` it for
				 * `/quest-back`; null otherwise.
				 */
				afk: "decide" | "hold" | null;
				/** The blocked quests a base quest's waits stall; null for a PR. */
				gates: Gate | null;
		  }
		| {
				action: "dispatch_start";
				/** Every wait on it is an outside one, so it starts with `quest start --cleared` once verified. */
				cleared: boolean;
				/** The open PRs that change the quest's file. */
				overlaps: string[];
				dependents: number;
				size: Size;
				role: QuestRole;
				arm: Arm | null;
				cohort: string | null;
				models: readonly RoutedModel[];
		  }
	);

/** One open PR as `plan` reads it. */
export interface PullState {
	/** Its triage from the sweep over every open PR. */
	sweep: PullFiles;
	pull: Pick<OpenPull, "branch" | "head" | "body">;
	/** Null when the sweep already settles it: held, or in the merge queue. */
	status: Status | null;
	/** Its `## Waiting` items. */
	waits: CheckedWait[];
	/** Whether its base refuses a head with unresolved review threads. */
	resolvesThreads: boolean;
	/** The workflow files on its base, which say where a required check runs. */
	workflows: readonly string[];
}

/** Everything `plan` decides from. */
export interface NextFacts {
	/** The upstream, as `owner/repo`. */
	repository: string;
	/** Who is asking, and whether they can push to the upstream. */
	viewer: string;
	push: boolean;
	/** The upstream default branch's quests, and the folder its tree sits in, such as `app/`, or `""` at the top level. */
	docs: Doc[];
	prefix: string;
	pulls: PullState[];
	/** The base quests with `## Waiting` items, in `quest waiting`'s order. */
	waiting: WaitingQuest[];
	/** The quest branches someone holds, and the PR on each. */
	claims: { branch: string; url: string | null }[];
	/** The local date, `YYYY-MM-DD`. */
	today: string;
	afk: boolean;
	/** Why the session asking should hand its loop to a fresh one, if it should. */
	rotation: Reason[];
}

/**
 * The `## Decisions` labels that leave a choice on a `quest-plan/*` or `quest-import/*` PR unpicked, so it asks. Whether
 * an unflagged `Triage:` pick counts as settled is the maintainer's open question; it does today, and adding `Triage`
 * here makes those PRs ask.
 */
const UNPICKED = ["Agent", "AFK"];

const PLANNING = /^quest-(?:plan|import)\//;
/** Branches quest's own skills and commands open, which their skill or quest already covers. */
const SKILL_BRANCH = /^(?:quest-[a-z]+|retire)\//;
const RELEASE_BRANCH = /^release-plz-/;
/** Paths whose every edit takes a new review, trivial or not. */
const WORKFLOWS = /^\.github\/(?:workflows|actions)\//;

/** Landing stops a person made, which end the merge pick. */
const MANUAL = ["manual", "manually_disabled"];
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

const reason = (code: ReasonCode, detail: string | null = null): Reason => ({ code, detail });

/** Whether `body`'s `## Decisions` has an item opening with one of `labels`. */
function decided(body: string, labels: readonly string[]): boolean {
	const label = new RegExp(`^[*_\`]*(?:${labels.join("|")})\\b`, "i");
	return sectionItems(body, "Decisions").some(({ text }) => label.test(text));
}

/** Whether the advisor's `drop` stands, with no later maintainer entry overruling it. */
function dropped(body: string): boolean {
	let standing = false;
	for (const { text } of sectionItems(body, "Decisions")) {
		if (/^[*_`]*Advisor[*_`]*:[*_`\s]*drop\b/i.test(text)) standing = true;
		else if (/^[*_`]*Maintainer\b/i.test(text)) standing = false;
	}
	return standing;
}

/** An event's filters, and the branches it names, if any. */
function filtered(filter: unknown): { filters: Record<string, unknown>; branches: string[] | undefined } {
	const filters = object(filter ?? {});
	return { filters, branches: filters.branches === undefined ? undefined : [filters.branches].flat().map(String) };
}

/** Whether an event with `filter` runs for `branch`; `maybe` when that turns on the paths changed or on what was done. */
function triggers(filter: unknown, branch: string): "always" | "maybe" | "never" {
	const { filters, branches } = filtered(filter);
	if (branches !== undefined && !branches.some((glob) => new Bun.Glob(glob).match(branch))) return "never";
	// A push limited to tags runs on no branch.
	if ("tags" in filters && branches === undefined && !("branches-ignore" in filters)) return "never";
	const types = filters.types === undefined ? undefined : [filters.types].flat();
	const conditional = ["paths", "paths-ignore", "branches-ignore"].some((name) => name in filters);
	return conditional || (types !== undefined && !types.includes("synchronize")) ? "maybe" : "always";
}

/**
 * Where a required check no head has reported yet runs, by the base's workflow triggers: on a `pull` request's head, only
 * on a `queue` candidate, or `unknown` when they do not say.
 */
export function reporter(
	check: string,
	workflows: readonly string[],
	{ base, branch }: { base: string; branch: string },
): "pull" | "queue" | "unknown" {
	// A required workflow, named by its repository and path, runs on the PR itself.
	if (/^[^\s:]+\/[^\s:]+:.+\.ya?ml$/.test(check)) return "pull";
	const app = / \(from app (\d+)\)$/.exec(check);
	if (app !== null && app[1] !== "15368") return "unknown";
	const name = app === null ? check : check.slice(0, app.index);
	let queue = false;
	let unknown = false;
	for (const text of workflows) {
		let on: Record<string, unknown>;
		let jobs: [string, Record<string, unknown>][];
		try {
			const parsed = object(Bun.YAML.parse(text));
			on =
				typeof parsed.on === "string"
					? { [parsed.on]: null }
					: Array.isArray(parsed.on)
						? Object.fromEntries(parsed.on.map((event) => [String(event), null]))
						: object(parsed.on);
			jobs = Object.entries(object(parsed.jobs)).map(([id, job]) => [id, object(job)]);
		} catch {
			unknown = true;
			continue;
		}
		// A PR event's branches name its base, and a push's the branch pushed.
		const runs = Object.entries(on).map(([event, filter]) =>
			event.startsWith("pull_request")
				? triggers(filter, base)
				: event === "push"
					? triggers(filter, branch)
					: ("never" as const),
		);
		const onPull = runs.find((each) => each === "always") ?? runs.find((each) => each === "maybe");
		const onQueue =
			"merge_group" in on ||
			("push" in on && filtered(on.push).branches?.every((glob) => glob.startsWith("quest-queue/")) === true);
		if (!onPull && !onQueue) continue;
		for (const [id, job] of jobs) {
			const called = typeof job.name === "string" ? job.name : id;
			// A matrix job reports as `name (values)`, and one calling a workflow as `name / inner job`.
			const reports = [name, name.split(" / ")[0]!].some((each) => each === called || each.startsWith(`${called} (`));
			if (onPull && (called.includes("${{") || (reports && onPull === "maybe"))) unknown = true;
			else if (reports && onPull) return "pull";
			else if (reports) queue = true;
		}
	}
	return queue && !unknown ? "queue" : "unknown";
}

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
function classify(state: PullState, facts: NextFacts, tracked: boolean): Verdict | null {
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

	const failing = status.checks.failing.filter((check) => check.name !== QUEUE_CHECK);
	const conflicting = status.mergeable === "conflicting";
	// Auto-merge stays on through a conflict, a failed required check, and a push, none of which it lands.
	const moved = status.autoMerge !== null && status.autoMerge.head !== null && status.autoMerge.head !== status.head;
	const armed = status.autoMerge !== null && !moved && !conflicting && !failing.some((check) => check.required);
	if (status.mergeQueue !== null || armed) return { action: "wait", reasons: [reason("queued")] };

	const abandoned = status.idleReason === "abandoned";
	if (!abandoned && (status.holds.length > 0 || status.starterHold !== null)) {
		const [hold] = status.holds;
		const since = hold
			? `${hold.label}, ${hold.age ?? "unknown age"}`
			: `draft, last active ${status.starterHold!.age}`;
		return { action: "wait", reasons: [reason("held", since)], judge: ["stale_hold"] };
	}

	const findings = failing.some((check) => check.name === REVIEW_CONTEXT);
	const broken = failing.filter((check) => check.name !== REVIEW_CONTEXT);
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
	const counted = passed === "current" || passed === "diff-identical";
	// A review may count that this read could not check, so a new one could be a needless round.
	const unread = counted ? null : (status.reviewUnread ?? null);
	const untracked: JudgeGate[] = tracked || status.securityPassExempt ? [] : ["untracked_feature"];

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
	// A second unlock is the user's, and the first is always recorded as `AFK (unsure)`.
	const unsure = status.afkUnsure ?? 0;
	if (dropped(body)) return { action: "ask_human", reasons: [reason("advisor_drop"), ...faults], waits };
	if (locked)
		return { action: "ask_human", reasons: [reason("review_lock"), ...faults], waits, decidable: unsure === 0 };
	if (abandoned)
		return { action: "dispatch_iterate", reasons: [reason("abandoned_hold"), ...faults], judge: untracked, waits };

	if (waits.length > 0) {
		const others = waits.filter((wait) => !reviewerOutage(wait));
		const maintainer = others.filter(onMaintainer);
		const decisions = maintainer.every((wait) => wait.kind === "decision");
		if (maintainer.length > 0 && (planning || !decisions))
			return { action: "ask_human", reasons: [reason("maintainer_wait"), ...faults], waits, decidable: decisions };
		// `quest advise` settles an implementation PR's decisions, except those the rules reserve.
		if (maintainer.length > 0)
			return {
				action: "dispatch_iterate",
				reasons: [reason("maintainer_decision"), ...faults],
				judge: ["reserved_decision", ...untracked],
				waits,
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
		const range = section(body, "Validation");
		return range !== null && body.slice(range.start, range.end).includes(status.head)
			? { action: "wait", reasons: [reason("writer_steps")] }
			: { action: "dispatch_review", reasons: [reason("missing_review")] };
	}
	if (unread !== null) return { action: "wait", reasons: [reason("review_unverified", unread)] };
	const edits = passed === "stale";
	if (!counted && !edits) return { action: "dispatch_review", reasons: [reason("missing_review")], judge: untracked };
	if (edits && (!writer || sweep.files.some((path) => WORKFLOWS.test(path))))
		return { action: "dispatch_review", reasons: [reason("stale_review", record!.head)], judge: untracked };

	if (unsure > 0) return { action: "ask_human", reasons: [reason("afk_unsure", String(unsure))] };
	const flagged = status.decisions !== "clear";
	if (planning && ((flagged && !decided(body, ["Maintainer"])) || decided(body, UNPICKED)))
		return { action: "ask_human", reasons: [reason("unsettled_choices")] };
	if (flagged && !writer) return { action: "ask_human", reasons: [reason("decisions_pending")] };
	if (flagged) {
		const range = section(body, "Review");
		if (range === null || body.slice(range.start, range.end).trim() === "")
			return {
				action: "dispatch_review",
				reasons: [reason("decisions_pending", "## Review names none")],
				judge: untracked,
			};
		if (!decided(body, ["Maintainer", "Advisor"]))
			return { action: "dispatch_iterate", reasons: [reason("decisions_pending")], judge: untracked };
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
	const unanswered =
		stopped === null || SHOWN.includes(stopped.reason)
			? []
			: ([manual ? "manual_dequeue" : "landing_stopped"] as const);
	return {
		action: "merge_candidate",
		reasons: [
			reason("gates_passed", moved ? `auto-merge is on ${status.autoMerge!.head}; disable it first` : null),
			...unanswered.map((code) => reason(code, detail)),
		],
		judge: [
			"plan_override",
			"pivot",
			"trust_boundary",
			"irreversible",
			...untracked,
			...(planning ? (["plan_choices"] as const) : []),
			...(flagged ? (["flagged_decisions"] as const) : []),
			...(edits ? (["trivial_edits"] as const) : []),
			...(expected.some((check) => check.runs === "unknown") ? (["queue_only_checks"] as const) : []),
			...unanswered,
		],
	};
}

/** Whether every one of `waits` names a reference that went stale: a sign to verify it, never proof that it cleared. */
const stale = (waits: readonly CheckedWait[]) => waits.every((wait) => (wait.evidence ?? []).length > 0);

const judging = (gates: readonly JudgeGate[]) => gates.map((gate) => ({ gate, question: JUDGE[gate] }));

/**
 * A `rotate` when the session should hand off, then one action per open PR, ready quest, and waiting quest, in
 * {@link ACTIONS} order. PRs come longest idle first, asks
 * open with the base waits that stall other quests, and starts and waits keep `quest unblocked`'s and
 * `quest waiting`'s order.
 */
export function plan(facts: NextFacts): NextAction[] {
	const { docs, today } = facts;
	const byPath = new Map(docs.map((doc) => [doc.path, doc]));
	const common = (path: string | null) => ({
		pr: null,
		quest: path,
		head: null,
		idleSince: null,
		judge: [],
		waits: [],
		hosts: path === null ? null : hosts(byPath.get(path)!),
	});
	const claims = new Map(facts.claims.map((claim) => [claim.branch, claim]));

	const pulls = facts.pulls.flatMap((state): NextAction[] => {
		const { sweep, pull, status } = state;
		const inBase = pull.head?.toLowerCase() === facts.repository.toLowerCase();
		const named = branchQuest(pull.branch);
		// Editing a quest's file proves nothing, since any PR may fix a link in one, so only the branch names what it carries.
		const verdict = classify(state, facts, byPath.has(named) || (inBase && SKILL_BRANCH.test(pull.branch)));
		if (verdict === null) return [];
		const { action, reasons, judge = [], waits = [], decidable = false } = verdict;
		const item = {
			...common(byPath.has(named) ? named : null),
			pr: sweep.url,
			head: status?.head ?? sweep.headSha ?? null,
			idleSince: status?.idleSince ?? sweep.idleSince ?? null,
			reasons,
			judge: judging(judge),
			waits,
		};
		if (action !== "ask_human") return [{ ...item, action }];
		return [{ ...item, action, afk: facts.afk ? (decidable ? "decide" : "hold") : null, gates: null }];
	});
	pulls.sort((a, b) => Date.parse(a.idleSince ?? "") - Date.parse(b.idleSince ?? ""));

	const waitsOf = new Map(facts.waiting.map((quest) => [quest.path, quest.waits]));
	const start = (path: string, dependents: number, cleared: CheckedWait[]): NextAction => {
		const doc = byPath.get(path)!;
		const sized = size(doc)!;
		const role = questRole(doc);
		const ranked = role === "advice" ? ADVICE[sized].models : WRITERS[sized];
		// A cleared start stays out of any writer A/B, whose cohorts enroll quests ready on their own.
		const writers = cleared.length ? { role, arm: null, cohort: null, models: ranked } : questWriters(doc);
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
			dependents,
			size: sized,
			...writers,
			// Only the first entry runs the arm.
			models: writers.models.map((entry, i) => ({
				...entry,
				routeCommand: routeLine(sized, entry, i === 0 ? writers : {}),
			})),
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
		const checked = [doc, ...ancestors(docs, path)].flatMap((each) => waitsOf.get(each.path) ?? []);
		if (standingWaits(docs, doc).length === checked.length && !checked.some(onMaintainer) && stale(checked))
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
		...(facts.rotation.length ? [{ ...common(null), action: "rotate" as const, reasons: facts.rotation }] : []),
		...quests.filter(stalling),
		...pulls,
		...starts,
		...quests.filter((item) => !stalling(item)),
		...claimed,
	];
	return ACTIONS.flatMap((action) => all.filter((item) => item.action === action));
}

/** An action as one tab-separated line: the action, its PR or quest, its reasons, and the gates left to judge. */
export function nextLine(item: NextAction): string {
	const reasons = item.reasons.map(({ code, detail }) => (detail === null ? code : `${code} (${detail})`)).join(", ");
	const afk = item.action === "ask_human" && item.afk !== null ? `; afk ${item.afk}` : "";
	const judge = item.judge.length ? `judge ${item.judge.map(({ gate }) => gate).join(", ")}` : "-";
	const fleet = item.fleet ? [`hosts ${item.fleet.ranked.map(({ host }) => host).join(", ") || "none"}`] : [];
	return [item.action, item.pr ?? item.quest ?? "-", `${reasons}${afk}`, judge, ...fleet]
		.join("\t")
		.replace(/\r\n|\r|\n/g, "\\n");
}

/** Why the session `env` names should hand its loop to a fresh one: it compacted, or its spend is flagged as runaway. */
export function rotation(env: NodeJS.ProcessEnv): Reason[] {
	const session = currentSession(env);
	if (session === null) return [];
	const count = compactions(env, session);
	return [
		...(count > 0 ? [reason("compacted", String(count))] : []),
		...(isCachedRunawaySession(env, session.harness, session.session) ? [reason("runaway")] : []),
	];
}

/** Read what `plan` decides from: `docs` at the upstream default branch's tip `base`, and everything else live. */
export async function gather(
	root: string,
	up: Upstream,
	tree: { base: string; branches: Map<string, string>; docs: Doc[] },
	options: { afk: boolean; today: string; now: number; rotation: Reason[] },
	deps: ClaimDependencies,
): Promise<NextFacts> {
	if (up.github === null) throw new Error("quest next reads GitHub, and the remote is not on GitHub");
	const { repository, defaultBranch, push, prefix } = up.github;
	const { docs, base } = tree;
	const reader = await deps.reader(repository);
	const paths = ready(docs, options.today);
	const [sweeps, open, viewer, { claims }] = await Promise.all([
		openPullFiles(reader, repository),
		openPullRequests(reader, repository),
		reader.viewer(),
		held(root, up, paths.map(questBranch), deps, tree.branches),
	]);
	const byNumber = new Map(open.map((pull) => [pull.number, pull]));
	// A PR opened or closed between the two reads is left to the next run.
	const pulls = sweeps.filter(({ number }) => byNumber.has(number));
	const settled = (sweep: PullFiles) => sweep.inMergeQueue === true || sweep.idleReason === "held";
	const unsettled = pulls.filter((sweep) => !settled(sweep));
	const bases = [...new Set(unsettled.map((sweep) => sweep.base!))];
	const [statuses, waiting, needs] = await Promise.all([
		pullRequestStatuses(
			unsettled.map(({ number }) => ({ ...repository, number })),
			reader.deps,
		),
		checkWaits(
			root,
			up.github,
			docs,
			pulls.map(({ number }) => byNumber.get(number)!).filter((pull) => handedBack(pull.body)),
			{ today: options.today, now: options.now, base: () => base, reader: deps.reader, warn: deps.warn },
		),
		Promise.all(
			bases.map(async (branch) => {
				const { rules } = await requirements(reader, repository, branch);
				const resolvesThreads = rules.some(
					(rule) => rule.type === "pull_request" && object(rule.parameters).required_review_thread_resolution === true,
				);
				const tip = branch === defaultBranch ? base : upstreamTip(root, up.git, branch);
				return [branch, { resolvesThreads, workflows: workflowsAt(root, tip) }] as const;
			}),
		),
	]);
	const status = new Map(unsettled.map(({ number }, index) => [number, statuses[index]!]));
	const required = new Map(needs);
	const handed = new Map(waiting.map((each) => [each.pr, each]));
	return {
		repository: `${repository.owner}/${repository.repo}`,
		viewer,
		push: push === true,
		docs,
		prefix,
		pulls: pulls.map((sweep) => ({
			sweep,
			pull: byNumber.get(sweep.number)!,
			status: status.get(sweep.number) ?? null,
			waits: handed.get(sweep.url)?.waits ?? [],
			...(required.get(sweep.base!) ?? { resolvesThreads: false, workflows: [] }),
		})),
		waiting: waiting.filter(({ pr }) => pr === null),
		claims,
		today: options.today,
		afk: options.afk,
		rotation: options.rotation,
	};
}

/** The text of each workflow file at `commit`. */
function workflowsAt(root: string, commit: string): string[] {
	return git(root, ["ls-tree", "--full-tree", "-z", "--name-only", commit, ".github/workflows/"])
		.split("\0")
		.filter((path) => /\.ya?ml$/.test(path))
		.map((path) => git(root, ["show", `${commit}:${path}`]));
}
