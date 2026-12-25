// `quest next`: what a coordinator does next. It reads the open PRs, quests, and waits once, then `plan` sorts each into
// one typed action. `plan` is a pure function of those facts: it decides every gate a program can, and names the rest
// under `judge` for the coordinator. Nothing here writes.

import { refused as causedByRefused } from "@kixel-ai/quest-core/caused";
import {
	ancestors,
	branchQuest,
	type Doc,
	type HostFacts,
	hostMismatch,
	hostsNamed,
	QUEST_ROLES,
	questBranch,
	questRole,
	SIZES,
	type Size,
	size,
	standingHosts,
} from "@kixel-ai/quest-core/doc";
import type { OpenPull, PullFiles, PullRequest, Status } from "@kixel-ai/quest-core/forge";
import { AWAITING_PICK_LABEL } from "@kixel-ai/quest-core/hold";
import { reviewerOutage } from "@kixel-ai/quest-core/idle";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import { autoMergeOptOut, MANIFEST_FILE } from "@kixel-ai/quest-core/manifest";
import { type Decider, decisions, handedBack, sectionText } from "@kixel-ai/quest-core/pr-body";
import { ready } from "@kixel-ai/quest-core/ready";
import { ARMS, type Arm } from "@kixel-ai/quest-core/record";
import { ASK_FIRST } from "@kixel-ai/quest-core/reviews";
import { type CheckedWait, checkedWait, gate, unblocked, type WaitingQuest } from "@kixel-ai/quest-core/unblocked";
import { onMaintainer, standingWaits } from "@kixel-ai/quest-core/waiting";
import { openPullRequests } from "@kixel-ai/quest-github/claims";
import { type GitHubReader, object, repositoryPath, requirements } from "@kixel-ai/quest-github/client";
import { fileTexts, headFiles, openPullFiles } from "@kixel-ai/quest-github/files";
import { QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { REVIEW_CONTEXT, reviewStatuses, writerComments } from "@kixel-ai/quest-github/review-trust";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { DEFAULT_SIZE, higher, type Model, model, questWriters, WRITERS } from "../review/models";
import { attemptStall } from "../review/stall";
import { git } from "../sys/git";
import { isCachedRunawaySession } from "../telemetry/health";
import { type PrStateDependencies, pullStates, type PullState as RecordedPull } from "../telemetry/pr-state";
import { routeLine } from "../telemetry/route-command";
import { type ClaimDependencies, held, type Upstream, upstreamTip } from "./claims";
import { fleet, ROUTED_ROLES } from "./fleet";
import { landingCheck } from "./landed";
import { checkWaits } from "./liveness";
import { compactions, currentSession, spentLoop } from "./loop";
import { PARKING, PLANNING, parkedLanding, type Routine, routine, supersededDraft } from "./routine";
import { iterateWriters } from "./writers";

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
type ActionKind = (typeof ACTIONS)[number];

/** Each gate `quest next` cannot decide, as the question the coordinator settles before acting. */
const JUDGE = {
	...ASK_FIRST,
	untracked_feature:
		"No base quest covers it: is it more than a clear bug, test, or docs fix, with no maintainer pick?",
	plan_choices: "Was every kept quest and choice in it picked, as Merge picks requires?",
	flagged_decisions: "Does a Maintainer: entry in ## Decisions settle each item in ## Review?",
	trivial_edits:
		"Is every commit since the reviewed head trivial, as /quest-merge defines it? If not, run /quest-review.",
	queue_only_checks: "Do the workflow triggers show that each unreported required check runs only on queue candidates?",
	landing_stopped: "Did a push or rerun since the queue dropped it fix why? If not, run /quest-iterate.",
	manual_dequeue: "Did the maintainer take it out of the queue? If so, it needs their new pick.",
	wait_cleared: "Has the whole condition cleared? Evidence shows only that a reference went stale.",
	stale_hold: "Is the hold stale (ask before taking it over), or your own delegate's finished draft?",
	implemented_elsewhere: "Does an open PR that changes this quest's file already implement it?",
} as const;
type JudgeGate = keyof typeof JUDGE;

/** Why an item got its action. */
const REASON_CODES = [
	"abandoned_hold",
	"afk_unsure",
	"auto_merge_off",
	"awaiting_pick",
	"caused_by",
	"changes_requested",
	"checks_pending",
	"checks_unreported",
	"claim_without_pr",
	"cleared_wait",
	"compacted",
	"conflict",
	"contributor_pick",
	"decisions_pending",
	"failed_checks",
	"gates_passed",
	"head_moved",
	"held",
	"landing_stopped",
	"loop_budget",
	"maintainer_wait",
	"manual_dequeue",
	"mergeability_unknown",
	"missing_review",
	"no_write_access",
	"open_findings",
	"outside_wait",
	"parking",
	"queued",
	"ready_quest",
	"release",
	"review_lock",
	"review_stall",
	"review_unverified",
	"reviewer_outage",
	"runaway",
	"security_pass",
	"security_pass_failed",
	"signal",
	"stale_blocked_draft",
	"stale_review",
	"unresolved_threads",
	"unsettled_choices",
	"writer_steps",
] as const;
type ReasonCode = (typeof REASON_CODES)[number];

const reasonGiven = s.object({
	code: s.enum(REASON_CODES),
	/** What was seen, such as the failed checks' names. */
	detail: s.nullable(s.string()),
});

type Reason = Infer<typeof reasonGiven>;

const common = {
	/** The PR's URL, or null for a quest without one or a `rotate`. */
	pr: s.nullable(s.string()),
	/** The base quest it is or carries. */
	quest: s.nullable(s.string()),
	/** The PR head this was decided on, which `quest merge --land` takes. */
	head: s.nullable(s.string()),
	idleSince: s.nullable(s.string()),
	/** Why, most pressing first; never empty. */
	reasons: s.array(reasonGiven),
	/** The gates left to the coordinator; settle each before acting. */
	judge: s.array(s.object({ gate: s.enum(Object.keys(JUDGE) as JudgeGate[]), question: s.string() })),
	/** The `## Waiting` items behind it, with any evidence that a reference went stale. */
	waits: s.array(checkedWait),
	/** The `## Hosts` of the base quest and the epics above it, or null without one. */
	hosts: s.nullable(hostsNamed),
	/** With `--hosts`, where a `dispatch_*` action may run, best first. */
	fleet: s.optional(fleet),
};

const routedModel = s.object({ ...model.shape, routeCommand: s.string() });

/** One entry that can run a start or iterate, with the command its session records the routing with. */
type RoutedModel = Infer<typeof routedModel>;

/** What runs a start or iterate, the first entry in the writer A/B `arm` when there is one. */
const routed = {
	size: s.enum(SIZES),
	arm: s.nullable(s.enum(ARMS)),
	cohort: s.nullable(s.string()),
	models: s.array(routedModel),
};

/** What `quest next --json` prints of each action. */
export const nextAction = s.union(
	s.object({
		action: s.enum(["rotate", "merge_candidate", "dispatch_review", "wait"]),
		...common,
	}),
	// Its size is the work left on the PR, not its quest's.
	s.object({ action: s.literal("dispatch_iterate"), ...common, ...routed }),
	s.object({
		action: s.literal("ask_human"),
		...common,
		/**
		 * With `--afk`, whether `/quest-afk` may `decide` it by taking the recommended option, or must `hold` it for
		 * `/quest-back`; null otherwise.
		 */
		afk: s.nullable(s.enum(["decide", "hold"])),
		/** The blocked quests a base quest's waits stall; null for a PR. */
		gates: s.nullable(gate),
	}),
	s.object({
		action: s.literal("dispatch_start"),
		...common,
		/** Every wait on it is an outside one, so it starts with `quest start --cleared` once verified. */
		cleared: s.boolean,
		/** The open PRs that change the quest's file. */
		overlaps: s.array(s.string()),
		/** Why the host running `quest next` cannot start it, by its `## Hosts`; another host still may. */
		localHostMismatch: s.nullable(s.string()),
		dependents: s.number(),
		role: s.enum(QUEST_ROLES),
		...routed,
	}),
);

/** One thing to do next. */
export type NextAction = Infer<typeof nextAction>;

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
	/** Why its base lands nothing without a maintainer's pick, or null when it does. */
	optOut: string | null;
	/** Whether it is a planning PR that needs no pick of its own. */
	routine: Routine | null;
	/** Whether `quest pr park` can retire a draft into its base. */
	parkable: boolean;
	/** Its writers and review findings as Kixel Quest records them, or null when unknown. */
	recorded: RecordedPull | null;
	/** Why its failing review stopped converging since a writer last commented, or null while it has not. */
	stall: string | null;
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
	/** Epoch milliseconds. */
	now: number;
	/** The host asking. */
	host: HostFacts;
	afk: boolean;
	/** Why the session asking should hand its loop to a fresh one, if it should. */
	rotation: Reason[];
}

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

/** Branches quest's own skills and commands open, which their skill or quest already covers. */
const SKILL_BRANCH = /^(?:quest-[a-z]+|retire)\//;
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

const reason = (code: ReasonCode, detail: string | null = null): Reason => ({ code, detail });

/** Whether `body`'s `## Decisions` has an item by one of `deciders`. */
const decided = (body: string, deciders: readonly Decider[]): boolean =>
	decisions(body).some(({ by }) => by !== null && deciders.includes(by));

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

/** Whether a local review counts for the head. */
const reviewed = ({ reviewRecord }: Status): boolean =>
	reviewRecord?.localReview === true && (reviewRecord.state === "current" || reviewRecord.state === "diff-identical");

/** A check whose failure a formatter run fixes. */
const FORMATTING = /\b(?:fmt|treefmt|format(?:ting)?|prettier)\b/i;

/** The failed checks an iterate fixes: neither the review's own nor the queue's report. */
const brokenChecks = (status: Status) =>
	status.checks.failing.filter(({ name }) => name !== REVIEW_CONTEXT && name !== QUEUE_CHECK);

/**
 * The size of the work `reasons` leave on a PR: XS when mechanical, such as a merge, body fix, or format run; S for one or
 * two targeted fixes; and `quest`'s own size, from M to L, for more, a high finding, or unfinished work no review passed.
 */
export function iterateSize(
	reasons: readonly Reason[],
	{ status, recorded }: { status: Status; recorded: RecordedPull | null },
	quest: Size | null,
): Size {
	const has = (code: ReasonCode) => reasons.some((each) => each.code === code);
	const rework = higher("M", quest === "XL" ? "L" : (quest ?? "M"));
	if (has("stale_blocked_draft")) return "XS";
	if ((has("abandoned_hold") || has("cleared_wait")) && !reviewed(status)) return rework;
	const seats = has("open_findings") ? (recorded?.progress.attempts.at(-1)?.seats ?? []) : [];
	const findings = seats.flatMap((seat) => seat.findings).filter(({ open }) => open);
	if (findings.some(({ severity }) => severity === "high")) return rework;
	// Nothing says how many findings there are, or how severe.
	if (has("open_findings") && findings.length === 0) return DEFAULT_SIZE;
	const checks = brokenChecks(status);
	const stops = reasons.filter(
		({ code, detail }) => code === "landing_stopped" && !detail?.startsWith("merge_conflict"),
	);
	// A required reviewer's unresolved thread is also a signal, so it counts once.
	const threads = has("unresolved_threads") || has("changes_requested") ? status.threads : [];
	const signals = status.signals.filter(({ url }) => !threads.some((thread) => thread.url === url));
	const fixes =
		(checks.length === 1 && FORMATTING.test(checks[0]!.name) ? 0 : checks.length) +
		findings.length +
		signals.length +
		threads.length +
		stops.length +
		(has("cleared_wait") ? 1 : 0);
	return fixes === 0 ? "XS" : fixes <= 2 ? "S" : rework;
}

/** `models` with the command each one's session records its routing with; only the first entry runs the arm. */
const withRoutes = (
	action: keyof typeof ROUTED_ROLES,
	size: Size,
	{ arm, cohort, models }: { arm: Arm | null; cohort: string | null; models: readonly Model[] },
): RoutedModel[] =>
	models.map((entry, i) => ({
		...entry,
		routeCommand: routeLine(size, entry, { ...(i === 0 ? { arm, cohort } : {}), role: ROUTED_ROLES[action] }),
	}));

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
			...(flagged ? (["flagged_decisions"] as const) : []),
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
		hosts: path === null ? null : standingHosts(docs, byPath.get(path)!),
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
		if (action === "dispatch_iterate") {
			const doc = byPath.get(named);
			// `classify` sends only a PR whose status was read to an iterate.
			const sized = iterateSize(reasons, { status: status!, recorded: state.recorded }, doc ? size(doc) : null);
			const { arm, cohort, models } = iterateWriters(sized, state.recorded?.writers ?? null);
			return [
				{ ...item, action, size: sized, arm, cohort, models: withRoutes(action, sized, { arm, cohort, models }) },
			];
		}
		if (action !== "ask_human") return [{ ...item, action }];
		return [{ ...item, action, afk: facts.afk ? (decidable ? "decide" : "hold") : null, gates: null }];
	});
	pulls.sort((a, b) => Date.parse(a.idleSince ?? "") - Date.parse(b.idleSince ?? ""));

	const waitsOf = new Map(facts.waiting.map((quest) => [quest.path, quest.waits]));
	const start = (path: string, dependents: number, cleared: CheckedWait[]): NextAction => {
		const doc = byPath.get(path)!;
		const sized = size(doc)!;
		// A cleared start stays out of any writer A/B, whose cohorts enroll quests ready on their own.
		const writers = cleared.length
			? { role: questRole(doc), arm: null, cohort: null, models: WRITERS[sized] }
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
			localHostMismatch: hostMismatch(docs, doc, facts.host),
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
	const elsewhere =
		item.action === "dispatch_start" && item.localHostMismatch !== null ? `; not here: ${item.localHostMismatch}` : "";
	const fleet = item.fleet ? [`hosts ${item.fleet.ranked.map(({ host }) => host).join(", ") || "none"}`] : [];
	return [item.action, item.pr ?? item.quest ?? "-", `${reasons}${afk}${elsewhere}`, judge, ...fleet]
		.join("\t")
		.replace(/\r\n|\r|\n/g, "\\n");
}

/** Why the session `env` names should hand the loop at `root` to a fresh one: it compacted, its spend is flagged as runaway, or it ran the loop past its budget. */
export function rotation(env: NodeJS.ProcessEnv, root: string, now = Date.now()): Reason[] {
	const session = currentSession(env);
	if (session === null) return [];
	const count = compactions(env, session);
	const spent = spentLoop(root, session, now);
	return [
		...(count > 0 ? [reason("compacted", String(count))] : []),
		...(isCachedRunawaySession(env, session.harness, session.session) ? [reason("runaway")] : []),
		...(spent !== null ? [reason("loop_budget", spent.spent)] : []),
	];
}

/** Read what `plan` decides from: `docs` at the upstream default branch's tip `base`, and everything else live. */
export async function gather(
	root: string,
	up: Upstream,
	tree: { base: string; branches: Map<string, string>; docs: Doc[] },
	options: Pick<NextFacts, "afk" | "today" | "now" | "rotation" | "host">,
	deps: ClaimDependencies & PrStateDependencies,
): Promise<NextFacts> {
	if (up.github === null) throw new Error("quest next reads GitHub, and the remote is not on GitHub");
	const { repository, repositoryId, defaultBranch, push, prefix } = up.github;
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
	const [statuses, recorded, waiting, needs] = await Promise.all([
		pullRequestStatuses(
			unsettled.map(({ number }) => ({ ...repository, number })),
			reader.deps,
		),
		pullStates(
			unsettled.map(({ number }) => ({ repositoryId, number })),
			deps,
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
				const needs = await requirements(reader, repository, branch);
				const { rules } = needs;
				const parkable = branch === defaultBranch && parkedLanding(needs) !== null;
				const resolvesThreads = rules.some(
					(rule) => rule.type === "pull_request" && object(rule.parameters).required_review_thread_resolution === true,
				);
				const tip = branch === defaultBranch ? base : upstreamTip(root, up.git, branch);
				const manifest = git(root, ["ls-tree", "--full-tree", "--name-only", tip, MANIFEST_FILE]);
				const optOut = autoMergeOptOut(manifest === "" ? null : git(root, ["show", `${tip}:${MANIFEST_FILE}`]));
				return [branch, { resolvesThreads, workflows: workflowsAt(root, tip), optOut, parkable }] as const;
			}),
		),
	]);
	const status = new Map(unsettled.map(({ number }, index) => [number, statuses[index]!]));
	const records = new Map(unsettled.map(({ number }, index) => [number, recorded[index]!]));
	const required = new Map(needs);
	const handed = new Map(waiting.map((each) => [each.pr, each]));
	const name = `${repository.owner}/${repository.repo}`;
	const inBase = (pull: OpenPull) => pull.head?.toLowerCase() === name.toLowerCase();
	const routines = new Map(
		await Promise.all(
			unsettled.map(async (sweep) => {
				const pull = byNumber.get(sweep.number)!;
				if (!inBase(pull)) return [sweep.number, null] as const;
				const [head, target] = [sweep.headSha!, sweep.base!];
				const kind = await routine(
					{ branch: pull.branch, body: pull.body, changes: sweep.changes, prefix },
					{
						texts: (at, paths) => fileTexts(reader, repository, at === "head" ? head : target, paths),
						draft: async (number) => {
							const draft = byNumber.get(number);
							const sha = pulls.find((each) => each.number === number)?.headSha;
							return draft?.draft && inBase(draft) && sha !== undefined ? { branch: draft.branch, sha } : null;
						},
					},
				);
				if (kind !== "park") return [sweep.number, kind] as const;
				// Nothing reviewed it, so the head's own files must be the one quest, and the check it would land by stands in.
				if ((await headFiles(reader, repository, target, head))?.length !== 1) return [sweep.number, null] as const;
				const findings = await landingCheck(root)({
					remote: `https://github.com/${name}.git`,
					base: target,
					branch: pull.branch,
					sha: head,
					token: deps.github().token,
					repository: name,
					closing: issueReferences(pull.body, name, true),
				});
				return [sweep.number, findings.length === 0 ? kind : null] as const;
			}),
		),
	);
	const stalls = new Map(
		await Promise.all(
			unsettled.map(async ({ number }, index) => {
				const attempts = recorded[index]?.progress.attempts ?? [];
				const failing = statuses[index]!.checks.failing.some((check) => check.name === REVIEW_CONTEXT);
				if (!failing || attemptStall(attempts) === null) return [number, null] as const;
				return [number, await stallSince(reader, { ...repository, number }, attempts)] as const;
			}),
		),
	);
	return {
		repository: name,
		viewer,
		push: push === true,
		docs,
		prefix,
		pulls: pulls.map((sweep) => ({
			sweep,
			pull: byNumber.get(sweep.number)!,
			status: status.get(sweep.number) ?? null,
			waits: handed.get(sweep.url)?.waits ?? [],
			...(required.get(sweep.base!) ?? { resolvesThreads: false, workflows: [], optOut: null, parkable: false }),
			routine: routines.get(sweep.number) ?? null,
			recorded: records.get(sweep.number) ?? null,
			stall: stalls.get(sweep.number) ?? null,
		})),
		waiting: waiting.filter(({ pr }) => pr === null),
		claims,
		...options,
	};
}

/**
 * Why `attempts` on `pr` stalled since a writer last commented or a review last passed or was accepted, as `quest review`
 * counts it, or null. Attempts carry no time, so the failed review statuses set since say how many came after.
 */
async function stallSince(
	reader: GitHubReader,
	pr: PullRequest,
	attempts: readonly ReviewAttempt[],
): Promise<string | null> {
	const [comments, reviews] = await Promise.all([writerComments(reader, pr), reviewStatuses(reader, pr)]);
	const last = comments.at(-1);
	const told = last === undefined ? -Infinity : Date.parse(last.at);
	// GraphQL names only each commit's newest status, so a commit reviewed since then lists every one it was given.
	const lists = await Promise.all(
		reviews
			.filter(({ status }) => Date.parse(String(status.createdAt)) > told)
			.map(({ oid }) => reader.all(`${repositoryPath(pr)}/commits/${oid}/statuses?per_page=100`)),
	);
	const set = lists
		.flat()
		.filter(({ context }) => context === REVIEW_CONTEXT)
		.map(({ state, created_at }) => ({ state, at: Date.parse(String(created_at)) }));
	const answered = Math.max(told, ...set.filter(({ state }) => state === "success").map(({ at }) => at));
	if (answered === -Infinity) return attemptStall(attempts);
	return attemptStall(attempts, set.filter(({ state, at }) => state === "failure" && at > answered).length);
}

/** The text of each workflow file at `commit`. */
function workflowsAt(root: string, commit: string): string[] {
	return git(root, ["ls-tree", "--full-tree", "-z", "--name-only", commit, ".github/workflows/"])
		.split("\0")
		.filter((path) => /\.ya?ml$/.test(path))
		.map((path) => git(root, ["show", `${commit}:${path}`]));
}
