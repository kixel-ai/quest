import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { type Doc, parse, type Size } from "@kixel-ai/quest-core/doc";
import * as experiments from "@kixel-ai/quest-core/experiments";
import type { PullFiles, Status } from "@kixel-ai/quest-core/forge";
import { handBackWaits } from "@kixel-ai/quest-core/pr-body";
import { commit } from "@kixel-ai/quest-core/test/git-history";
import { type CheckedWait, type WaitingQuest, waiting } from "@kixel-ai/quest-core/unblocked";
import * as github from "@kixel-ai/quest-github/claims";
import * as files from "@kixel-ai/quest-github/files";
import * as trust from "@kixel-ai/quest-github/review-trust";
import * as status from "@kixel-ai/quest-github/status";
import type { HostProbe } from "../src/ci/probe";
import type { ClaimDependencies, Upstream } from "../src/pr/claims";
import { hostList, type ProbedHost, probeFleet, rankFleet, rankWork } from "../src/pr/fleet";
import { nextAction } from "../src/pr/next/action";
import { reporter } from "../src/pr/next/checks";
import { gather, type NextFacts, type PullState } from "../src/pr/next/gather";
import { plan as planned } from "../src/pr/next/plan";
import { nextLine } from "../src/pr/next/render";
import { type Routine, type RoutinePull, routine } from "../src/pr/routine";
import * as models from "../src/review/models";
import type { PrStateDependencies, PullState as RecordedPull } from "../src/telemetry/pr-state";
import { routeCommand, routeLine, routeOptions } from "../src/telemetry/route-command";
import { described, TODAY, Tree, tempDir } from "./fixture";

afterEach(() => {
	mock.restore();
});

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const AT = "2026-12-20T00:00:00Z";
const LATER = "2026-12-21T00:00:00Z";
const QUEUE_WORKFLOW =
	"on:\n  push:\n    branches: [quest-queue/main/candidate]\njobs:\n  build:\n    name: Queue build\n    uses: ./.github/workflows/build.yml\n";
const PULL_WORKFLOW = "on:\n  pull_request:\njobs:\n  lint:\n    runs-on: x\n";

/** `plan`, whose actions `quest schema next` describes. */
const plan = (given: NextFacts) => planned(given).map((action) => described(nextAction, action));

/** Base quests by file name under `quest/m0/`, each a body after its Goal. */
function tree(quests: Record<string, string> = {}, size: Size = "S"): Doc[] {
	return [
		parse("quest/README.md", "# Quests\n\n## Goal\n\nAll.\n"),
		parse("quest/m0/README.md", "# m0\n\n## Goal\n\nWork.\n"),
		...Object.entries(quests).map(([name, body]) =>
			parse(`quest/m0/${name}`, `# [${size}] ${name}\n\n## Goal\n\nWork.\n${body}`),
		),
	];
}

const check = (name: string, required = true, result = "failure") => ({ name, required, result, url: null });

type Given = Partial<Omit<Status, "checks">> & {
	checks?: Partial<Status["checks"]>;
	branch?: string;
	/** The head repository, the upstream unless a fork. */
	from?: string;
	body?: string;
	files?: string[];
	renamedFrom?: string[] | null;
	sweep?: Partial<PullFiles>;
	waits?: CheckedWait[];
	resolvesThreads?: boolean;
	workflows?: string[];
	optOut?: string;
	routine?: Routine | null;
	parkable?: boolean;
	recorded?: RecordedPull;
	trivial?: boolean;
	stall?: string;
};

/** A writer's ready PR that passes every mechanical gate, changed by `given`. */
function pull(given: Given = {}, number = 1): PullState {
	const {
		branch = "quest/m0/a",
		from = "o/r",
		body = "",
		files = ["src/a.ts"],
		renamedFrom,
		sweep,
		checks,
		...rest
	} = given;
	const { waits = handBackWaits(body), resolvesThreads = false, workflows = [QUEUE_WORKFLOW], ...others } = rest;
	const {
		optOut = null,
		routine = null,
		parkable = true,
		recorded = null,
		trivial = false,
		stall = null,
		...status
	} = others;
	const url = `https://github.com/o/r/pull/${number}`;
	return {
		sweep: { number, url, files, changes: {}, headSha: HEAD, base: "main", idleSince: LATER, ...sweep },
		...(renamedFrom !== undefined && { renamedFrom }),
		pull: { branch, head: from, sha: HEAD, body },
		waits,
		resolvesThreads,
		workflows,
		optOut,
		routine,
		parkable,
		recorded,
		trivial,
		stall,
		status: {
			url,
			author: { login: "writer", access: "write" },
			state: "open",
			draft: false,
			head: HEAD,
			mergeable: "mergeable",
			mergeState: "blocked",
			reviewDecision: null,
			autoMerge: null,
			mergeQueue: null,
			landingStopped: null,
			reviews: [],
			checkpoints: [],
			reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: [] },
			securityPass: null,
			securityPassExempt: false,
			decisions: "clear",
			reactions: [],
			threads: [],
			signals: [],
			afkUnsure: 0,
			holds: [],
			starterHold: null,
			idleSince: LATER,
			idleAge: "1 day ago",
			idleReason: "actionable",
			duplicates: [],
			...status,
			checks: { state: "success", passed: 1, failing: [], pending: [], expected: [], ...checks },
		},
	};
}

function facts(given: Partial<NextFacts> = {}): NextFacts {
	return {
		repository: "o/r",
		viewer: "writer",
		push: true,
		docs: tree({ "a.md": "" }),
		prefix: "",
		pulls: [],
		waiting: [],
		claims: [{ branch: "quest/m0/a", url: "https://github.com/o/r/pull/1" }],
		today: TODAY,
		now: Date.parse(LATER),
		host: { os: "linux", arch: "x86_64", nix: true },
		afk: false,
		wip: { maxWaitingPrs: 5, maxOpenDrafts: 15 },
		heldWriters: new Set(),
		only: null,
		...given,
	};
}

/** The one action for a PR, as `action: codes [judge]`. */
function decide(given: Given, context: Partial<NextFacts> = {}): string {
	const [item, ...rest] = plan(facts({ pulls: [pull(given)], ...context })).filter(({ pr }) => pr !== null);
	expect(rest).toEqual([]);
	const judge = item!.judge.map(({ gate }) => gate).filter((gate) => !ALWAYS.includes(gate));
	const afk = item!.action === "ask_human" && item!.afk !== null ? ` ${item!.afk}` : "";
	return `${item!.action}: ${item!.reasons.map(({ code }) => code).join(" ")}${afk}${judge.length ? ` [${judge.join(" ")}]` : ""}`;
}

/** The gates every merge candidate leaves to the coordinator. */
const ALWAYS = ["plan_override", "pivot", "trust_boundary", "irreversible"];
const reader = { author: { login: "stranger", access: "read" as const } };
const bot = { author: { login: "dependabot", access: "read" as const }, securityPassExempt: true };
const thread = {
	id: "T",
	path: "a.ts",
	line: 1,
	outdated: false,
	lastAuthor: "bot",
	url: "https://github.com/o/r/pull/1#t",
};
const signal = {
	kind: "decision" as const,
	url: "https://github.com/o/r/pull/1#c",
	author: "writer",
	text: "Maintainer decision",
};
const hold = { label: "quest:active", token: "L", takenAt: AT, age: "3 hours ago", eventUrl: null };
const armed = (head: string | null) => ({ method: "squash", enabledBy: "writer", enabledAt: AT, head });
const stopped = (reason: string, at = LATER) => ({
	landingStopped: { reason, actor: "queue", at, answered: at !== LATER },
});
const waits = (items: string) => ({ draft: true, body: `## Waiting\n\n${items}\n` });
const DECISION = "- Maintainer: which?\n  - One (Recommended) - why\n  - Two - why not";
const stale: CheckedWait = {
	line: 1,
	party: "moq-dev/moq",
	kind: "prose",
	text: "lands #1",
	evidence: [{ kind: "pr-merged", ref: "moq-dev/moq#1", detail: "merged" }],
};

test("a PR that passes every mechanical gate is a merge candidate, never an approved merge", () => {
	const [item] = plan(facts({ pulls: [pull()] }));
	expect(item).toMatchObject({ action: "merge_candidate", quest: "quest/m0/a.md", head: HEAD });
	expect(item!.judge.map(({ gate }) => gate)).toEqual(ALWAYS);
	expect(item!.judge.every(({ question }) => question.endsWith("?") || question.includes("?"))).toBe(true);
});

const cases: [string, Given, string][] = [
	// Waits
	["queued", { mergeQueue: { state: "queued", position: 1, enqueuedAt: AT } }, "wait: queued"],
	["armed on the head", { autoMerge: armed(HEAD) }, "wait: queued"],
	["armed on a head GitHub cannot name yet", { autoMerge: armed(null) }, "wait: queued"],
	[
		"armed on an unnamed head with a signal",
		{ autoMerge: armed(null), signals: [signal] },
		"dispatch_iterate: signal auto_merge_unverified",
	],
	[
		"armed on an unnamed head with changes requested",
		{ autoMerge: armed(null), reviewDecision: "changes_requested", threads: [thread] },
		"dispatch_iterate: changes_requested auto_merge_unverified",
	],
	[
		"armed on an unnamed head with open findings",
		{ autoMerge: armed(null), checks: { failing: [check("quest review", false)] } },
		"dispatch_iterate: open_findings auto_merge_unverified",
	],
	[
		"armed on an unnamed head with threads the base resolves",
		{ autoMerge: armed(null), threads: [thread], resolvesThreads: true },
		"dispatch_iterate: unresolved_threads auto_merge_unverified",
	],
	[
		"armed on an unnamed head with threads the base ignores",
		{ autoMerge: armed(null), threads: [thread] },
		"wait: queued",
	],
	[
		"armed on an unnamed head with an unsettled AFK (unsure)",
		{ autoMerge: armed(null), afkUnsure: 1 },
		"ask_human: afk_unsure auto_merge_unverified",
	],
	[
		"armed on an unnamed head with an unsettled AFK (unsure) while checks run",
		{ autoMerge: armed(null), afkUnsure: 1, checks: { pending: [check("CI")] } },
		"ask_human: afk_unsure auto_merge_unverified",
	],
	["armed on the head with a signal", { autoMerge: armed(HEAD), signals: [signal] }, "wait: queued"],
	["armed on an older head", { autoMerge: armed(OLD) }, "merge_candidate: gates_passed"],
	["armed but conflicting", { autoMerge: armed(HEAD), mergeable: "conflicting" }, "dispatch_iterate: conflict"],
	["held", { holds: [hold], idleReason: "held" }, "wait: held [stale_hold]"],
	[
		"a draft its starter holds",
		{ draft: true, starterHold: { lastActive: AT, age: "1 day ago", url: "" }, idleReason: "held" },
		"wait: held [stale_hold]",
	],
	["moved since the sweep", { head: OLD }, "wait: head_moved"],
	["a required check running", { checks: { pending: [check("CI")] } }, "wait: checks_pending"],
	["an optional check running", { checks: { pending: [check("CI", false)] } }, "merge_candidate: gates_passed"],
	["mergeability not computed", { mergeable: "unknown" }, "wait: mergeability_unknown"],
	// Iterates
	["a hold proven ended", { holds: [hold], idleReason: "abandoned" }, "dispatch_iterate: abandoned_hold"],
	["a failed optional check", { checks: { failing: [check("CI", false)] } }, "dispatch_iterate: failed_checks"],
	[
		"open review findings",
		{ checks: { failing: [check("quest review", false)] }, reviewRecord: null },
		"dispatch_iterate: open_findings missing_review",
	],
	[
		"the queue's own report of an old pick",
		{ checks: { failing: [check("quest queue", false)] } },
		"merge_candidate: gates_passed",
	],
	["an unanswered signal", { signals: [signal] }, "dispatch_iterate: signal"],
	["threads the base resolves", { threads: [thread], resolvesThreads: true }, "dispatch_iterate: unresolved_threads"],
	["threads the base ignores", { threads: [thread] }, "merge_candidate: gates_passed"],
	[
		"changes requested",
		{ reviewDecision: "changes_requested", threads: [thread] },
		"dispatch_iterate: changes_requested",
	],
	[
		"an unfinished Caused by line",
		{ body: "## Caused by\n\n- [o/r#3](https://github.com/o/r/pull/3) - broke it\n" },
		"dispatch_iterate: caused_by",
	],
	// Reviews
	["no counting review", { reviewRecord: null }, "dispatch_review: missing_review"],
	[
		"a review no local reviewer made",
		{ reviewRecord: { state: "current", head: HEAD, localReview: false, askFirst: [] } },
		"dispatch_review: missing_review",
	],
	[
		"a review GitHub cannot compare",
		{ reviewRecord: { state: "unknown", head: OLD, localReview: true, askFirst: [] } },
		"dispatch_review: missing_review",
	],
	[
		"a review the clone could not check",
		{ reviewRecord: { state: "unknown", head: OLD, localReview: true, askFirst: [] }, reviewUnread: "no remote" },
		"wait: review_unverified",
	],
	[
		"no pass, with a status the clone could not check",
		{ reviewRecord: null, reviewUnread: "x" },
		"wait: review_unverified",
	],
	["a review that counts beside one unread", { reviewUnread: "x" }, "merge_candidate: gates_passed"],
	[
		"a conflict beside an unread review",
		{ mergeable: "conflicting", reviewRecord: null, reviewUnread: "x" },
		"dispatch_iterate: conflict review_unverified",
	],
	[
		"edits since the review",
		{ reviewRecord: { state: "stale", head: OLD, localReview: true, askFirst: [] } },
		"dispatch_review: stale_review",
	],
	[
		"edits since the review proven trivial",
		{ reviewRecord: { state: "stale", head: OLD, localReview: true, askFirst: [] }, trivial: true },
		"merge_candidate: gates_passed",
	],
	[
		"edits since the review of a workflow PR",
		{
			reviewRecord: { state: "stale", head: OLD, localReview: true, askFirst: [] },
			files: [".github/workflows/ci.yml"],
		},
		"dispatch_review: stale_review",
	],
	[
		"edits since a bot PR's review",
		{ ...bot, reviewRecord: { state: "stale", head: OLD, localReview: true, askFirst: [] } },
		"dispatch_review: stale_review",
	],
	// Asks
	[
		"changes requested with nothing left to fix",
		{ reviewDecision: "changes_requested" },
		"ask_human: changes_requested",
	],
	[
		"a review lock",
		{ idleReason: "locked", checks: { failing: [check("quest review")] } },
		"ask_human: review_lock open_findings",
	],
	["a lock handed back as a wait", { locked: true, ...waits(DECISION) }, "ask_human: review_lock"],
	["a lock under an ended hold", { locked: true, holds: [hold], idleReason: "abandoned" }, "ask_human: review_lock"],
	[
		"a contributor's lock, whatever their body waits on",
		{ ...reader, locked: true, idleReason: "maintainer", body: "## Waiting\n\n- Maintainer: merge it\n" },
		"ask_human: review_lock",
	],
	[
		"a stalled review",
		{ checks: { failing: [check("quest review")] }, stall: "s" },
		"ask_human: review_stall open_findings",
	],
	[
		"a stalled review handed back as a decision",
		{ checks: { failing: [check("quest review")] }, stall: "s", ...waits(DECISION) },
		"ask_human: review_stall open_findings",
	],
	[
		"a stalled review under an ended hold",
		{ checks: { failing: [check("quest review")] }, stall: "s", holds: [hold], idleReason: "abandoned" },
		"ask_human: review_stall open_findings",
	],
	["an unsettled AFK (unsure)", { afkUnsure: 1 }, "ask_human: afk_unsure"],
	["a release", { ...bot, branch: "release-plz-2026-12-20" }, "ask_human: release"],
	// Landing stops
	["a manual dequeue", stopped("manual"), "ask_human: manual_dequeue"],
	[
		"activity since a manual dequeue",
		stopped("manually_disabled", AT),
		"merge_candidate: gates_passed manual_dequeue [manual_dequeue]",
	],
	["a queue failure", stopped("failed_checks"), "dispatch_iterate: landing_stopped"],
	[
		"activity since a queue failure",
		stopped("failed_checks", AT),
		"merge_candidate: gates_passed landing_stopped [landing_stopped]",
	],
	["a conflict the queue found, since fixed", stopped("merge_conflict", AT), "merge_candidate: gates_passed"],
	["a queue that found no review", stopped("unreviewed"), "dispatch_review: landing_stopped"],
	["a stop with no known repair", stopped("tree_mismatch"), "ask_human: landing_stopped"],
	["a fixed Caused by drop", stopped("caused_by"), "merge_candidate: gates_passed"],
	// Decisions the reviewers flagged
	["flagged with an empty Review", { decisions: "pending" }, "dispatch_review: decisions_pending"],
	["flagged and unsettled", { decisions: "pending", body: "## Review\n\n- pick: a\n" }, "ask_human: decisions_pending"],
	[
		"flagged with only an agent's entry",
		{ decisions: "pending", body: "## Review\n\n- pick: a\n\n## Decisions\n\n- Advisor: keep — fine\n- Agent: b\n" },
		"ask_human: decisions_pending",
	],
	[
		"flagged with a settling entry",
		{ decisions: "pending", body: "## Review\n\n- pick: a\n\n## Decisions\n\n- Maintainer: keep — fine\n" },
		"merge_candidate: gates_passed [flagged_decisions]",
	],
	[
		"flagged with a settling entry for each cited place",
		{
			decisions: "pending",
			body: "## Review\n\n- `pick` `docs/a.md:3`: a\n- `pick` `b.ts:9`: b\n\n## Decisions\n\n- Maintainer: (`docs/a.md:3`) keep\n- Maintainer: b.ts:9 stays\n",
		},
		"merge_candidate: gates_passed",
	],
	["listed, then passed by another clone", { body: "## Review\n\n- pick: a\n" }, "ask_human: decisions_pending"],
	["flagged on a bot's PR", { ...bot, decisions: "pending" }, "ask_human: decisions_pending"],
	// Untracked work
	["no quest", { branch: "feat/x" }, "merge_candidate: gates_passed [untracked_feature]"],
	[
		"no quest and a conflict",
		{ branch: "feat/x", mergeable: "conflicting" },
		"dispatch_iterate: conflict [untracked_feature]",
	],
	[
		"documentation no quest covers",
		{ branch: "fix/x", files: ["docs/a.md", "README.md"] },
		"merge_candidate: gates_passed",
	],
	[
		"instructions no quest covers",
		{ branch: "fix/x", files: ["docs/a.md", "docs/AGENTS.md"] },
		"ask_human: agent_rules [untracked_feature]",
	],
	["a skill's branch", { branch: "quest-run/x" }, "merge_candidate: gates_passed"],
	[
		"a fork posing as a skill's branch",
		{ branch: "quest-run/x", from: "s/r" },
		"merge_candidate: gates_passed [untracked_feature]",
	],
	["a routine bot's PR", { ...bot, branch: "dependabot/x" }, "merge_candidate: gates_passed"],
	// Contributors
	["an unread contributor", { ...reader, securityPass: "missing" }, "dispatch_review: security_pass"],
	["a body edited since", { ...reader, securityPass: "stale-body" }, "dispatch_review: security_pass"],
	["a failed security pass", { ...reader, securityPass: "failed" }, "ask_human: security_pass_failed"],
	["an author nobody can name", { author: null, securityPass: null }, "dispatch_review: security_pass"],
	[
		"a cleared contributor without a review",
		{ ...reader, securityPass: "clear", reviewRecord: null },
		"dispatch_review: missing_review",
	],
	[
		"a cleared contributor whose review is unread",
		{ ...reader, securityPass: "clear", reviewRecord: null, reviewUnread: "x" },
		"wait: review_unverified",
	],
	["a cleared, reviewed contributor", { ...reader, securityPass: "clear" }, "ask_human: contributor_pick"],
	[
		"a contributor's conflict",
		{ ...reader, securityPass: "clear", mergeable: "conflicting" },
		"ask_human: contributor_pick conflict",
	],
	[
		"instructions in a contributor's body",
		{ ...reader, securityPass: "missing", ...waits(DECISION) },
		"dispatch_review: security_pass",
	],
	// Handed-back drafts
	["a decision", waits(DECISION), "ask_human: maintainer_wait"],
	["a maintainer's step", waits("- Maintainer (PC): plug it in"), "ask_human: maintainer_wait"],
	["a decision beside a step", waits(`${DECISION}\n- Maintainer (action): log in`), "ask_human: maintainer_wait"],
	["a checked-off decision", waits("- [x] Maintainer: ship it?"), "dispatch_review: cleared_wait"],
	["prose", { draft: true, body: "## Waiting\n\nHelp.\n" }, "ask_human: maintainer_wait"],
	["an outside wait", waits("- moq-dev/moq: a release"), "wait: outside_wait [wait_cleared]"],
	["an outside wait gone stale", { draft: true, waits: [stale] }, "dispatch_iterate: cleared_wait [wait_cleared]"],
	[
		"one of two outside waits gone stale",
		{ draft: true, waits: [stale, { ...stale, evidence: [] }] },
		"wait: outside_wait [wait_cleared]",
	],
	["a reviewer outage", waits("- Quest: quest review exited 3, usage limit"), "wait: reviewer_outage [wait_cleared]"],
	// Planning PRs
	["a plan PR's decision", { branch: "quest-plan/x", ...waits(DECISION) }, "ask_human: maintainer_wait"],
	["a settled plan PR", { branch: "quest-plan/x" }, "merge_candidate: gates_passed [plan_choices]"],
	[
		"a plan PR's own choice",
		{ branch: "quest-plan/x", body: "## Decisions\n\n- Agent: a\n" },
		"ask_human: unsettled_choices",
	],
	[
		"an import's AFK pick",
		{ branch: "quest-import/x", body: "## Decisions\n\n- AFK: a\n" },
		"ask_human: unsettled_choices",
	],
	[
		"an import flagged by a reviewer",
		{ branch: "quest-import/x", decisions: "pending" },
		"ask_human: unsettled_choices",
	],
	[
		"an add-only plan with a choice nobody picked",
		{ branch: "quest-plan/x", routine: "plan", body: "## Decisions\n\n- Agent: a\n" },
		"ask_human: unsettled_choices",
	],
	[
		"an add-only plan flagged by a reviewer",
		{ branch: "quest-plan/x", routine: "plan", decisions: "pending" },
		"ask_human: unsettled_choices",
	],
	[
		"an add-only plan nobody reviewed",
		{ branch: "quest-plan/x", routine: "plan", reviewRecord: null },
		"dispatch_review: missing_review",
	],
	[
		"a parked quest, which needs no review",
		{ branch: "quest-park/x", routine: "park", reviewRecord: null, decisions: undefined },
		"merge_candidate: gates_passed",
	],
	[
		"a parked quest with a wait of its own",
		{ branch: "quest-park/x", routine: "park", reviewRecord: null, ...waits("- Maintainer (action): log in") },
		"ask_human: maintainer_wait",
	],
	["another PR on a parking branch", { branch: "quest-park/x", reviewRecord: null }, "dispatch_review: missing_review"],
	// The base's opt-out
	["a base that lands nothing unpicked", { optOut: "auto_merge = false" }, "ask_human: auto_merge_off"],
	[
		"an opted-out base's unfinished PR",
		{ optOut: "auto_merge = false", mergeable: "conflicting" },
		"dispatch_iterate: conflict",
	],
	// `quest:awaiting-pick`
	["one only a person may pick", { awaitingPick: true }, "ask_human: awaiting_pick"],
	[
		"an unpicked PR on an opted-out base",
		{ awaitingPick: true, optOut: "auto_merge = false" },
		"ask_human: auto_merge_off awaiting_pick",
	],
	[
		"an unpicked PR changed trivially since its review and a manual dequeue",
		{
			awaitingPick: true,
			reviewRecord: { state: "stale", head: OLD, localReview: true, askFirst: [] },
			trivial: true,
			...stopped("manual", AT),
		},
		"ask_human: awaiting_pick manual_dequeue [manual_dequeue]",
	],
	[
		"an unpicked PR changed since its review",
		{ awaitingPick: true, reviewRecord: { state: "stale", head: OLD, localReview: true, askFirst: [] } },
		"dispatch_review: stale_review",
	],
	["an unpicked conflict", { awaitingPick: true, mergeable: "conflicting" }, "dispatch_iterate: conflict"],
	[
		"an unpicked failed check",
		{ awaitingPick: true, checks: { failing: [check("CI")] } },
		"dispatch_iterate: failed_checks",
	],
	["an unpicked PR without a review", { awaitingPick: true, reviewRecord: null }, "dispatch_review: missing_review"],
	// Agent rules, skills, and context
	["a PR editing AGENTS.md", { files: ["AGENTS.md"] }, "ask_human: agent_rules"],
	["a PR editing shipped context", { files: ["packages/cli/assets/context/rust.md"] }, "ask_human: agent_rules"],
	["a PR editing a shipped skill", { files: ["packages/cli/assets/skills/plan.md"] }, "ask_human: agent_rules"],
	["a PR renaming out of AGENTS.md", { files: ["docs/old.md"], renamedFrom: ["AGENTS.md"] }, "ask_human: agent_rules"],
	[
		"a PR whose renamed files could not all be listed",
		{ files: ["docs/old.md"], renamedFrom: null },
		"ask_human: agent_rules",
	],
	[
		"an unfinished PR editing AGENTS.md",
		{ files: ["AGENTS.md"], mergeable: "conflicting" },
		"dispatch_iterate: conflict",
	],
	[
		"an unreviewed PR editing AGENTS.md",
		{ files: ["AGENTS.md"], reviewRecord: null },
		"dispatch_review: missing_review",
	],
	["a PR editing CONTRIBUTING.md", { files: ["CONTRIBUTING.md"] }, "merge_candidate: gates_passed"],
	["a code PR's own choice", { body: "## Decisions\n\n- Agent: a\n" }, "merge_candidate: gates_passed"],
];
test.each(cases)("%s", (_, given, expected) => {
	expect(decide(given)).toBe(expected);
});

test("agent_rules asks as hold under --afk and still warns when auto-merge is armed on an older head", () => {
	const [item] = plan(facts({ afk: true, pulls: [pull({ files: ["packages/cli/assets/skills/plan.md"] })] }));
	expect(item).toMatchObject({ action: "ask_human", afk: "hold", reasons: [{ code: "agent_rules" }] });
	const [armedItem] = plan(facts({ pulls: [pull({ files: ["AGENTS.md"], autoMerge: armed(OLD) })] }));
	expect(armedItem).toMatchObject({
		action: "ask_human",
		reasons: [
			{
				code: "agent_rules",
				detail: `it changes AGENTS.md, which steers agents; auto-merge is on ${OLD}; disable it first`,
			},
		],
	});
});

test("an unflagged Triage: pick settles an import, as it does today", () => {
	const body = "## Decisions\n\n- Triage: Plan — worth it (alternatives: Close)\n";
	expect(decide({ branch: "quest-import/x", body })).toBe("merge_candidate: gates_passed [plan_choices]");
	expect(decide({ branch: "quest-import/x", body, decisions: "pending" })).toBe("ask_human: unsettled_choices");
	const settled = `## Review\n\n- pick: a\n\n${body}- Maintainer: a\n`;
	expect(decide({ branch: "quest-import/x", body: settled, decisions: "pending" })).toBe(
		"merge_candidate: gates_passed [plan_choices flagged_decisions]",
	);
});

const quest = (body = "", title = "[S] New") => `# ${title}\n\n## Goal\n\nWork.\n${body}`;
const PARKED = (sha: string) =>
	quest(`\n## Plan\n\nParked: parked/m0/a @ ${sha}\n\n## Waiting\n\n- moq-dev/moq: a release\n`);
const PICKED = "## Decisions\n\n- Maintainer: Plan [new](/quest/m0/new.md) as settled\n";
const GATED = quest(`\n## Waiting\n\n${DECISION}\n`);

test.each<[string, Partial<RoutinePull>, string | null, Routine | null]>([
	["an ungated quest nobody picked", {}, quest(), null],
	["a quest waiting on the maintainer's decision", {}, GATED, "plan"],
	["a quest waiting on someone else", {}, quest("\n## Waiting\n\n- moq-dev/moq: a release\n"), null],
	["a picked quest", { body: PICKED }, quest(), "plan"],
	["a triaged quest", { branch: "quest-import/x", body: PICKED.replace("Maintainer", "**Triage**") }, quest(), "plan"],
	["an agent's own pick", { body: PICKED.replace("Maintainer", "Agent") }, quest(), null],
	["a pick of another quest", { body: PICKED.replace("m0/new", "m0/new-er") }, quest(), null],
	["a pick beside an unpicked quest", { body: PICKED, changes: added("new", "other") }, quest(), null],
	["an epic that only groups quests", { changes: added("epic/README") }, quest("", "Epic"), "plan"],
	["a sized epic nobody picked", { changes: added("epic/README") }, quest("", "[S] Epic"), null],
	["a leaf without a size", {}, quest("", "New"), null],
	["an edit beside the new quest", { changes: { ...added("new"), "quest/m0/a.md": "modified" } }, GATED, null],
	["a deletion beside it", { changes: { ...added("new"), "quest/m0/a.md": "removed" } }, GATED, null],
	["a file outside the quest tree", { changes: { ...added("new"), "src/a.ts": "added" } }, GATED, null],
	["agent instructions in the quest tree", { changes: { ...added("new"), "quest/AGENTS.md": "added" } }, GATED, null],
	["another branch", { branch: "quest-run/x" }, GATED, null],
	["a tree below the top level", { prefix: "app/", changes: { "app/quest/m0/new.md": "added" } }, GATED, "plan"],
	["a quest the head lacks", {}, null, null],
])("a plan adding %s", async (_, given, text, expected) => {
	const plan = { branch: "quest-plan/x", body: "", prefix: "", changes: added("new"), ...given };
	const kind = await routine(plan, {
		texts: async (_at, paths) => new Map(paths.map((path) => [path, text])),
		draft: async () => null,
	});
	expect(kind).toBe(expected);
});

function added(...names: string[]): RoutinePull["changes"] {
	return Object.fromEntries(names.map((name) => [`quest/m0/${name}.md`, "added" as const]));
}

test.each<[string, { head?: string; base?: string; draft?: object | null } & Partial<RoutinePull>, Routine | null]>([
	["only adds a wait and the parked ref", {}, "park"],
	["schedules it", { head: quest("\nWork kept at `parked/m0/a`.\n\n## Scheduled\n\n- 2027-01-15 - later\n") }, "park"],
	["replaces an earlier wait", { base: quest("\n## Waiting\n\n- x: y\n") }, "park"],
	[
		"rewrites a line naming the ref",
		{ base: quest("\nRestore `parked/m0/a`.\n"), head: `${quest("\nDrop `parked/m0/a`.\n")}\n## Waiting\n\n- x: y\n` },
		null,
	],
	["adds a Plan that pins the draft's head", { head: PARKED(OLD) }, "park"],
	["parks again at a new head", { base: PARKED(HEAD), head: PARKED(OLD) }, "park"],
	["pins another head than it supersedes", { head: PARKED(HEAD) }, null],
	["drops where the work is kept", { base: PARKED(OLD) }, null],
	["adds a Plan of its own", { head: PARKED(OLD).replace("Parked:", "Rewrite it.\n\nParked:") }, null],
	["drops a maintainer's decision", { base: GATED }, null],
	[
		"keeps a maintainer's decision",
		{ base: GATED, head: `${GATED}\n## Scheduled\n\n- 2027-01-15 - \`parked/m0/a\`\n` },
		"park",
	],
	["adds no wait", { head: quest("\nWork kept at `parked/m0/a`.\n") }, null],
	["names no parked ref", { head: quest("\n## Waiting\n\n- moq-dev/moq: a release\n") }, null],
	["rewrites the Goal", { base: quest().replace("Work.", "Other work.") }, null],
	["names no draft", { body: "Parks it." }, null],
	["names a draft without its head", { body: "Supersedes: #9" }, null],
	["supersedes a draft that moved since", { draft: { branch: "quest/m0/a", sha: HEAD } }, null],
	["supersedes another quest's draft", { draft: { branch: "quest/m0/b", sha: OLD } }, null],
	["supersedes no open draft", { draft: null }, null],
	["edits a second file", { changes: { "quest/m0/a.md": "modified", "quest/m0/b.md": "modified" } }, null],
	["adds the quest", { changes: { "quest/m0/a.md": "added" } }, null],
	["touches a workflow", { changes: { ".github/workflows/ci.yml": "modified" } }, null],
	["is on another branch", { branch: "feat/x" }, null],
])("a parking PR that %s", async (_, given, expected) => {
	const { head, base, draft, ...rest } = {
		head: quest("\n## Waiting\n\n- moq-dev/moq: a release; work kept at `parked/m0/a`\n"),
		base: quest(),
		draft: { branch: "quest/m0/a", sha: OLD },
		branch: "quest-park/a",
		body: `Parks it.\n\nSupersedes: #9 (head ${OLD})\n`,
		prefix: "",
		changes: { "quest/m0/a.md": "modified" } as const,
		...given,
	};
	const kind = await routine(rest, {
		texts: async (at, paths) => new Map(paths.map((path) => [path, at === "head" ? head : base])),
		draft: async (number) => (number === 9 ? (draft as { branch: string; sha: string } | null) : null),
	});
	expect(kind).toBe(expected);
});

test("the sweep settles held and queued PRs without a status, and a closed PR drops out", () => {
	const bare = (sweep: Partial<PullFiles>): PullState => ({ ...pull({ sweep }), status: null });
	const of = (state: PullState) => plan(facts({ pulls: [state] })).map(nextLine);
	expect(of(bare({ inMergeQueue: true }))).toEqual(["wait\thttps://github.com/o/r/pull/1\tqueued\t-"]);
	expect(of(bare({ idleReason: "held", hold: "quest:active", holdTakenAt: AT }))).toEqual([
		`wait\thttps://github.com/o/r/pull/1\theld (quest:active since ${AT})\tjudge stale_hold`,
	]);
	expect(of(bare({ idleReason: "held", hold: null }))[0]).toContain(`held (draft, last active ${LATER})`);
	expect(of(pull({ state: "merged" }))).toEqual([]);
});

test("--afk marks what /quest-afk may decide and what it holds, and changes no action", () => {
	const afk = { afk: true };
	for (const branch of ["quest-plan/x", "quest/m0/x"])
		expect(decide({ branch, ...waits(DECISION) }, afk)).toBe("ask_human: maintainer_wait decide");
	for (const step of ["- Maintainer (action): log in", `${DECISION}\n- Maintainer (action): log in`])
		expect(decide(waits(step), afk)).toBe("ask_human: maintainer_wait hold");
	const flagged = { decisions: "pending" as const, body: "## Review\n\n- pick: a\n" };
	expect(decide(flagged, afk)).toBe("ask_human: decisions_pending hold");
	expect(decide({ idleReason: "locked" }, afk)).toBe("ask_human: review_lock decide");
	// The first AFK unlock left an `AFK (unsure)`, and a second is the user's.
	expect(decide({ idleReason: "locked", afkUnsure: 1 }, afk)).toBe("ask_human: review_lock hold");
	const stalled = { checks: { failing: [check("quest review")] }, stall: "s", ...waits(DECISION) };
	expect(decide(stalled, afk)).toBe("ask_human: review_stall open_findings hold");
	const held = [{ afkUnsure: 1 }, { awaitingPick: true }, { ...reader, securityPass: "clear" as const }];
	for (const given of [...held, stopped("manual")]) expect(decide(given, afk)).toMatch(/^ask_human: \S+ hold/);
	for (const [, given] of cases) {
		const kinds = [false, true].map((away) =>
			plan(facts({ afk: away, pulls: [pull(given)] })).map(({ action }) => action),
		);
		expect(kinds[1]).toEqual(kinds[0]);
	}
});

test("without write access, only the viewer's own fork PRs advance, up to the writer's steps", () => {
	const context = { push: false, viewer: "Stranger" };
	const mine = { ...reader, securityPass: "missing" as const, from: "stranger/r" };
	expect(decide({}, context)).toBe("wait: no_write_access");
	expect(decide({ ...mine, mergeable: "conflicting" }, context)).toBe("dispatch_iterate: conflict");
	expect(decide({ ...mine, reviewRecord: null }, context)).toBe("dispatch_review: missing_review");
	expect(decide({ ...mine, reviewRecord: null, body: `## Validation\n\nReviewed ${HEAD}.\n` }, context)).toBe(
		"wait: writer_steps",
	);
	expect(decide({ ...mine, body: `## Validation\n\nReviewed ${OLD}.\n` }, context)).toBe(
		"dispatch_review: missing_review",
	);
});

test("a required check nothing reported is queue-only, awaited, or the coordinator's to judge", () => {
	const expected = (name: string, workflows: string[], required = true) =>
		decide({ checks: { expected: [check(name, required, "expected")] }, workflows });
	const queue = "Queue build / Build (from app 15368)";
	expect(expected(queue, [QUEUE_WORKFLOW])).toBe("merge_candidate: gates_passed");
	expect(expected("lint", [QUEUE_WORKFLOW, PULL_WORKFLOW])).toBe("wait: checks_unreported");
	expect(expected("Other", [QUEUE_WORKFLOW])).toBe("merge_candidate: gates_passed [queue_only_checks]");
	expect(expected("Other", [], false)).toBe("merge_candidate: gates_passed");
	const runs = (name: string, workflows: string[], branch = "feat/x") =>
		reporter(name, workflows, { base: "main", branch });
	expect(runs(queue, ["on: merge_group\njobs:\n  a:\n    name: Queue build\n"])).toBe("queue");
	expect(runs("a (linux)", ["on: [merge_group, pull_request]\njobs:\n  a:\n    strategy: {}\n"])).toBe("pull");
	// Another app's check, an unreadable workflow, or a computed job name on PRs leaves it open.
	expect(runs("Queue build / Build (from app 7)", [QUEUE_WORKFLOW])).toBe("unknown");
	expect(runs(queue, [QUEUE_WORKFLOW, "on: ["])).toBe("unknown");
	const computed = `on: pull_request\njobs:\n  a:\n    name: \${{ matrix.os }}\n`;
	expect(runs(queue, [QUEUE_WORKFLOW, computed])).toBe("unknown");
	// A push runs on the branches it names, and on every branch when it names none but not when it names only tags.
	const on = (event: string, filter: string) => [
		`on:\n  ${event}:${filter}\njobs:\n  a:\n    name: Queue build\n`,
		QUEUE_WORKFLOW,
	];
	expect(runs(queue, on("push", "\n    branches: [main]"))).toBe("queue");
	expect(runs(queue, on("push", "\n    branches: ['feat/**']"))).toBe("pull");
	expect(runs(queue, on("push", ""))).toBe("pull");
	expect(runs(queue, on("push", "\n    tags: ['v*']"))).toBe("queue");
	// A pull request's filter names its base, as where only PRs into a release branch report the queue's check.
	expect(runs(queue, on("pull_request", "\n    branches: [release]"))).toBe("queue");
	expect(runs(queue, on("pull_request", "\n    branches: [main]"))).toBe("pull");
	// A path or activity filter may skip the workflow for good, so it never waits on its own.
	expect(runs(queue, on("pull_request", "\n    paths: ['docs/**']"))).toBe("unknown");
	expect(runs(queue, on("pull_request", "\n    types: [labeled]"))).toBe("unknown");
	expect(runs("o/r:.github/workflows/ci.yml", [])).toBe("pull");
});

/** Every combination of `axes`' values. */
function* product<T extends Record<string, readonly unknown[]>>(axes: T): Generator<{ [K in keyof T]: T[K][number] }> {
	const names = Object.keys(axes);
	const total = names.reduce((count, name) => count * axes[name]!.length, 1);
	for (let n = 0; n < total; n++) {
		let rest = n;
		const picked: Record<string, unknown> = {};
		for (const name of names) {
			const values = axes[name]!;
			picked[name] = values[rest % values.length];
			rest = Math.floor(rest / values.length);
		}
		yield picked as { [K in keyof T]: T[K][number] };
	}
}

test("no combination of facts makes a merge candidate past a mechanical gate", () => {
	// Planned together, so the quest tree is read once.
	const states: PullState[] = [];
	const landable: boolean[] = [];
	const bodies = ["", `## Waiting\n\n${DECISION}\n`, "## Review\n\n- pick: a\n"];
	// Each body parsed once: parsing one per state took most of the test's CPU.
	const waits = new Map(bodies.map((body) => [body, handBackWaits(body)]));
	for (const at of product({
		author: ["writer", "bot", "stranger"],
		mergeable: ["mergeable", "conflicting", "unknown"],
		failing: [null, "CI", "quest review"],
		record: ["current", "no local reviewer", "diff-identical", "stale", "trivial since", "unknown", null],
		decisions: ["clear", "pending"],
		body: bodies,
		unsure: [0, 1],
		reason: ["actionable", "held", "abandoned", "locked"],
		blocker: [null, "pending", "signal", "queued", "unpicked"],
	} as const)) {
		const given: Given = {
			...(at.author === "writer" ? {} : at.author === "bot" ? bot : { ...reader, securityPass: "clear" }),
			mergeable: at.mergeable,
			checks: {
				failing: at.failing === null ? [] : [check(at.failing)],
				pending: at.blocker === "pending" ? [check("Slow")] : [],
			},
			reviewRecord:
				at.record === null
					? null
					: at.record === "no local reviewer"
						? { state: "current", head: HEAD, localReview: false, askFirst: [] }
						: {
								state: at.record === "trivial since" ? "stale" : at.record,
								head: OLD,
								localReview: true,
								askFirst: [],
							},
			trivial: at.record === "trivial since",
			decisions: at.decisions,
			body: at.body,
			waits: waits.get(at.body)!,
			afkUnsure: at.unsure,
			awaitingPick: at.blocker === "unpicked",
			idleReason: at.reason,
			holds: at.reason === "held" || at.reason === "abandoned" ? [hold] : [],
			signals: at.blocker === "signal" ? [signal] : [],
			mergeQueue: at.blocker === "queued" ? { state: "queued", position: 1, enqueuedAt: AT } : null,
		};
		states.push(pull(given, states.length + 1));
		// The gates as /quest-merge and Merge picks state them, written apart from the planner's order.
		const reviewed =
			at.record === "current" ||
			at.record === "diff-identical" ||
			(at.record === "trivial since" && at.author === "writer");
		landable.push(
			at.author !== "stranger" &&
				at.mergeable === "mergeable" &&
				at.failing === null &&
				reviewed &&
				at.decisions === "clear" &&
				!at.body.includes("## Waiting") &&
				!(at.author === "writer" && at.body.includes("## Review")) &&
				at.unsure === 0 &&
				at.reason === "actionable" &&
				at.blocker === null,
		);
	}
	const actions = new Map(plan(facts({ pulls: states })).map((item) => [item.pr, item]));
	const wrong = states.filter(
		({ sweep }, index) => (actions.get(sweep.url)?.action === "merge_candidate") !== landable[index],
	);
	expect(wrong.slice(0, 3)).toEqual([]);
	expect(states.every(({ sweep }) => actions.has(sweep.url))).toBe(true);
	expect(landable.filter(Boolean).length).toBeGreaterThan(0);
});

test("ready quests start with their models, leaving out claims and naming open PRs that edit them", () => {
	const docs = tree({
		"a.md": "",
		"b.md": "\n## Hosts\n\n- macos - Metal\n",
		"c.md": "\n## Required\n\n- [B](/quest/m0/b.md) - first\n",
	});
	const editing = pull({ branch: "quest-plan/x", files: ["quest/m0/b.md"] }, 7);
	const found = plan(facts({ docs, pulls: [editing] })).filter(({ action }) => action === "dispatch_start");
	expect(found).toHaveLength(1);
	expect(found[0]).toMatchObject({
		quest: "quest/m0/b.md",
		pr: null,
		reasons: [{ code: "ready_quest" }],
		judge: [{ gate: "implemented_elsewhere" }],
		overlaps: ["https://github.com/o/r/pull/7"],
		cleared: false,
		dependents: 1,
		size: "S",
		role: "code",
		hosts: { os: ["macos"], arch: [], nix: false },
	});
	expect((found[0] as unknown as { models: unknown[] }).models.length).toBeGreaterThan(0);
	// A tree below the top level is named by its repository path.
	const nested = pull({ files: ["app/quest/m0/b.md"] }, 7);
	expect(plan(facts({ docs, prefix: "app/", pulls: [nested] })).at(-1)).toMatchObject({ overlaps: [nested.sweep.url] });
});

/** What each of three ready quests gets beside `pulls`, and why one does not start. */
function capped(pulls: PullState[], wip: NextFacts["wip"] = facts().wip) {
	const docs = tree({ "x.md": "", "y.md": "", "z.md": "" });
	const found = plan(facts({ docs, pulls, wip, claims: [] })).filter(({ pr }) => pr === null);
	expect(found.map(({ quest }) => quest)).toEqual(["quest/m0/x.md", "quest/m0/y.md", "quest/m0/z.md"]);
	const waits = found.filter(({ action }) => action === "wait");
	for (const { reasons, judge } of waits) {
		expect(reasons.map(({ code }) => code)).toEqual(["wip_capped"]);
		expect(judge).toEqual([]);
	}
	return {
		starts: found.filter(({ action }) => action === "dispatch_start").length,
		why: waits[0]?.reasons[0]?.detail ?? null,
	};
}

const many = (count: number, given: Given, from = 1) =>
	Array.from({ length: count }, (_, index) => pull({ branch: "feat/x", ...given }, from + index));
/** A draft a session holds, for which `gather` reads no status. */
const heldDraft = (given: Given, number: number): PullState => ({
	...pull({ branch: "feat/x", ...given, sweep: { draft: true, idleReason: "held", ...given.sweep } }, number),
	status: null,
});
const DRAFT = { draft: true, sweep: { draft: true } };

test("PRs waiting on the maintainer stop every start at the cap", () => {
	const asking = waits(DECISION);
	expect(capped(many(4, asking))).toEqual({ starts: 3, why: null });
	expect(capped(many(5, asking))).toEqual({ starts: 0, why: "5 waiting PRs >= cap 5" });
	const mixed = [...many(3, asking), ...many(2, { afkUnsure: 1 }, 4), heldDraft(asking, 6)];
	expect(capped([...mixed, heldDraft({ sweep: { afkUnsure: 2 } }, 7)])).toEqual({
		starts: 0,
		why: "7 waiting PRs >= cap 5",
	});
	expect(capped(many(2, asking), { maxWaitingPrs: 2, maxOpenDrafts: 0 }).starts).toBe(0);
	expect(capped(many(9, asking), { maxWaitingPrs: 0, maxOpenDrafts: 15 }).starts).toBe(3);
	expect(capped(many(9, asking), null).starts).toBe(3);
	// An outside wait, a reviewer outage, a queued PR, and one closed since the sweep need nothing from the maintainer.
	expect(capped(many(9, waits("- o/r: #1 lands"))).starts).toBe(3);
	expect(capped(many(9, waits("- Maintainer: `quest review` exited 3, a usage limit"))).starts).toBe(3);
	expect(capped(many(9, { ...asking, sweep: { inMergeQueue: true } })).starts).toBe(3);
	expect(capped(many(9, { ...asking, state: "closed" })).starts).toBe(3);
});

test("open drafts leave room only for the starts that fit under the cap", () => {
	expect(capped(many(12, DRAFT))).toEqual({ starts: 3, why: null });
	expect(capped(many(13, DRAFT))).toEqual({ starts: 2, why: "13 open drafts + 2 listed to start >= cap 15" });
	expect(capped([...many(14, DRAFT), heldDraft({}, 15)])).toEqual({ starts: 0, why: "15 open drafts >= cap 15" });
	expect(capped(many(20, DRAFT))).toEqual({ starts: 0, why: "20 open drafts >= cap 15" });
	expect(capped(many(1, DRAFT), { maxWaitingPrs: 0, maxOpenDrafts: 2 }).starts).toBe(1);
	expect(capped(many(20, DRAFT), { maxWaitingPrs: 5, maxOpenDrafts: 0 }).starts).toBe(3);
	expect(capped(many(20, DRAFT), null).starts).toBe(3);
	expect(capped(many(20, { sweep: { draft: true, inMergeQueue: true } })).starts).toBe(3);
});

test("a contributor's PRs never use up a cap, while a writer's from a fork do", () => {
	const given = { ...waits(DECISION), afkUnsure: 1, sweep: { draft: true, afkUnsure: 1 }, from: "stranger/r" };
	expect(capped(many(20, { ...given, ...reader })).starts).toBe(3);
	expect(capped(Array.from({ length: 20 }, (_, index) => heldDraft(given, index + 1))).starts).toBe(3);
	expect(capped(many(5, { ...given, from: "writer/r" })).starts).toBe(0);
});

test("the caps change only starts", () => {
	const docs = tree({
		"x.md": "",
		"ask.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"out.md": "\n## Waiting\n\n- moq-dev/moq: a release\n",
	});
	const pulls = [
		...many(6, waits(DECISION)),
		pull({ mergeable: "conflicting" }, 7),
		pull({}, 8),
		pull({ reviewRecord: null }, 9),
	];
	const given = { docs, pulls, claims: [], waiting: listed(docs, ["quest/m0/out.md"]) };
	const free = plan(facts({ ...given, wip: null }));
	const held = plan(facts(given));
	expect(new Set(free.map(({ action }) => action))).toEqual(
		new Set(["merge_candidate", "dispatch_iterate", "dispatch_review", "ask_human", "dispatch_start"]),
	);
	const rest = free.filter(({ action }) => action !== "dispatch_start");
	expect(held.slice(0, rest.length)).toEqual(rest);
	expect(held.slice(rest.length).map(({ action, quest, judge }) => [action, quest, judge])).toEqual(
		free.filter(({ action }) => action === "dispatch_start").map(({ quest }) => ["wait", quest, []]),
	);
	expect(nextLine(held.at(-1)!)).toEndWith("\twip_capped (6 waiting PRs >= cap 5)\t-");
});

const starts = (docs: Doc[]) =>
	plan(facts({ docs, claims: [] })).flatMap((item) => (item.action === "dispatch_start" ? [item] : []));

test("each entry carries the command its session records, every one with the PR's arm", () => {
	const docs = tree({ "c.md": "" });
	const listed = models.WRITERS.S;
	spyOn(models, "questWriters").mockReturnValue({ role: "code", arm: "B", cohort: "s-try", models: listed });
	expect(starts(docs)[0]!.models.map(({ routeCommand }) => routeCommand)).toEqual(
		listed.map(
			(each) =>
				`quest records route --size S --harness ${each.harness} --model ${each.model} --effort ${each.effort} --role implementing --arm B --cohort s-try`,
		),
	);
});

test("a start kept out of the writer A/B records the cohort it was kept out of on every entry", () => {
	const cohort = experiments.ENDED_EXPERIMENTS.find(({ id }) => id === "s-opus-effort-down")! as experiments.Experiment<
		"A" | "B"
	>;
	spyOn(experiments, "writerCohort").mockImplementation((size) => (size === "S" ? cohort : undefined));
	const commands = (size: Size) =>
		starts(tree({ "c.md": "\n## Role\n\n- advice\n" }, size))[0]!.models.map(({ routeCommand }) => routeCommand);
	for (const command of commands("S")) {
		expect(command).toEndWith(" --role implementing --excluded s-opus-effort-down");
		const parsed = routeCommand().action(() => {});
		parsed.parse(command.split(" ").slice(3), { from: "user" });
		expect(routeOptions(parsed.opts(), parsed.opts().harness).routing).toMatchObject({
			arm: null,
			cohort: null,
			experiments: { "s-opus-effort-down": "excluded" },
		});
	}
	// No cohort enrolls XS.
	for (const command of commands("XS")) expect(command).toEndWith(" --role implementing");
});

test("a routing command parses back to the decision it names", () => {
	const [first, second, third] = models.WRITERS.M;
	const passed = [
		{ ...first!, reason: "limited" as const },
		{ ...second!, reason: "logged-out" as const },
	];
	const line = routeLine("M", third!, { role: "iterating", passed });
	const command = routeCommand().action(() => {});
	command.parse(line.split(" ").slice(3), { from: "user" });
	expect(routeOptions(command.opts(), third!.harness)).toEqual({
		routing: { size: "M", picked: third!, arm: null, cohort: null, passed },
		role: "iterating",
	});
});

const GiB = 2 ** 30;

/** An idle Linux host whose every CLI runs, changed by `given`. */
function probed(host: string, given: Partial<HostProbe> & { load?: number; headroom?: number } = {}): ProbedHost {
	const { load = 0, headroom = 32, ...rest } = given;
	const probe: HostProbe = {
		os: "linux",
		arch: "x86_64",
		nix: true,
		memory: { total: 64 * GiB, available: 64 * GiB, need: 4 * GiB, headroom: headroom * GiB },
		pending: 0,
		cpu: { budget: 40, running: 0, runningCpu: load, queued: 0, queuedCpu: 0, backlog: false, pressure: null },
		ready: true,
		reason: null,
		reviewers: { claude: { state: "ready" }, codex: { state: "ready" } },
		...rest,
	};
	return { host, probe, error: null };
}

/** The first quest's fleet, ranked hosts by name and excluded ones with why. */
function fleetOf(probes: ProbedHost[], body = "", size: Size = "S") {
	const [item] = rankFleet(starts(tree({ "c.md": body }, size)), probes);
	const { ranked, excluded } = item!.fleet!;
	return {
		ranked,
		names: ranked.map(({ host }) => host),
		excluded: excluded.map(({ host, why }) => `${host}: ${why}`),
	};
}

test("admit --rank ranks probes for one dispatch as next --hosts does, and refuses what it cannot read", () => {
	const [listed] = starts(tree({ "a.md": "" }, "M"));
	const probes = [probed("loaded", { load: 20 }), probed("idle"), probed("mac", { os: "macos" })];
	const work = {
		action: "dispatch_start",
		size: "M",
		models: listed!.models,
		arm: listed!.arm,
		cohort: listed!.cohort,
		hosts: { os: ["linux"], arch: [], nix: false },
	};
	const rank = (hosts: unknown[], change: object = {}) =>
		rankWork(JSON.stringify({ hosts, work: { ...work, ...change } }));
	const fleet = rank([...probes, { host: "down", probe: null, error: "timed out" }]);
	expect(fleet.ranked.map(({ host }) => host)).toEqual(["loaded", "idle"]);
	expect(fleet.excluded.map(({ host }) => host)).toEqual(["mac", "down"]);
	expect(fleet.ranked[0]!.routeCommand).toBe(listed!.models[0]!.routeCommand);
	// Where platform does not matter, a host nobody could probe ranks last.
	expect(rank([{ host: "down", probe: null }, probes[1]!], { hosts: null }).ranked.map(({ host }) => host)).toEqual([
		"idle",
		"down",
	]);
	expect(() => rank([probes[0]!, probes[0]!])).toThrow("give each host once");
	expect(() => rank([{ host: "odd", probe: { ready: true } }])).toThrow("unreadable snapshot");
	expect(() => rank(probes, { size: "XXL" })).toThrow("size");
	expect(() => rankWork("nope")).toThrow();
});

const percent = (remainingPercent: number) => ({ remainingPercent, updatedAt: AT });
const bad = (state: "missing" | "logged-out" | "unsupported" | "unavailable") => ({ state, error: "why" });
const all = { claude: { state: "ready" }, codex: { state: "ready" } } as const;

test("hosts with room rank as listed, whatever their load or memory, and one that cannot be probed comes last", () => {
	const { ranked, names } = fleetOf([
		{ host: "down", probe: null, error: "Connection refused" },
		probed("full", { ready: false, reason: "queue" }),
		probed("loaded", { load: 20 }),
		probed("small", { headroom: 8 }),
		probed("pending", { pending: 1, headroom: 60 }),
		probed("big", { headroom: 48 }),
	]);
	expect(names).toEqual(["loaded", "small", "pending", "big", "full", "down"]);
	expect(ranked.at(-1)).toMatchObject({ ready: null, load: null, error: "Connection refused" });
	expect(ranked[0]).toMatchObject({ ready: true, load: 0.5, entry: 0, error: null });
});

test("a host is excluded when its review sandbox is broken or too few reviewers can run", () => {
	const { names, excluded } = fleetOf(
		[
			probed("broken", { reviewers: { ...all, codex: bad("unsupported") } }),
			probed("alone", { reviewers: { ...all, codex: bad("missing") } }),
			probed("spent", { quota: { claude: percent(0) } }),
			probed("sound"),
			// A quest there that reports no reviewers says nothing against it.
			probed("older", { reviewers: undefined as never }),
		],
		"",
		"M",
	);
	expect(names).toEqual(["sound", "older"]);
	expect(excluded).toEqual([
		"broken: codex cannot review there: why",
		"alone: too few reviewers can run: codex missing",
		"spent: too few reviewers can run: claude limited",
	]);
	// S seats Claude alone, so only a host where no reviewer runs, or Claude's sandbox is broken, is out.
	const codexless = { ...all, codex: bad("missing") };
	const small = fleetOf([
		probed("alone", { reviewers: codexless }),
		probed("broken", { reviewers: { ...all, claude: bad("unsupported") } }),
		probed("none", { reviewers: { ...codexless, claude: bad("logged-out") } }),
	]);
	expect(small.names).toEqual(["alone"]);
	expect(small.excluded).toEqual([
		"broken: claude cannot review there: why",
		"none: too few reviewers can run: claude logged-out, codex missing",
	]);
});

test("SSH hides a macOS login and Codex's Windows sandbox, so neither excludes a remote host", () => {
	const mac = { os: "macos" as const, reviewers: { ...all, claude: bad("logged-out") } };
	const windows = { os: "windows" as const, reviewers: { ...all, codex: bad("unsupported") } };
	expect(fleetOf([probed("mac", mac), probed("win", windows)], "", "M")).toMatchObject({
		names: ["mac", "win"],
		ranked: [{ entry: 0 }, { entry: 0 }],
	});
	expect(fleetOf([probed("local", mac)], "", "M").names).toEqual([]);
	expect(fleetOf([probed("local", windows)], "", "M").names).toEqual([]);
});

test("a host runs the first entry it can, naming those passed over, and ranks below one with room that runs a better entry", () => {
	const [astra, opus, neon] = models.WRITERS.S;
	spyOn(models, "questWriters").mockReturnValue({
		role: "code",
		arm: "A",
		cohort: "s-try",
		models: models.WRITERS.S,
	});
	const spent = { codex: percent(0) };
	const { ranked, excluded } = fleetOf([
		probed("opus", { quota: spent }),
		probed("full", { ready: false, reason: "queue" }),
		// Its model has quota left, whatever the provider's total says.
		probed("model", { load: 35, quota: { codex: { ...percent(0), models: { [astra!.model]: percent(5) } } } }),
		probed("none", { quota: { ...spent, claude: percent(0) } }),
	]);
	expect(ranked.map(({ host, entry }) => [host, entry])).toEqual([
		["model", 0],
		["opus", 1],
		["full", 0],
	]);
	expect(ranked[1]!.routeCommand).toBe(
		`quest records route --size S --harness claude --model ${opus!.model} --effort ${opus!.effort} --role implementing --arm A --cohort s-try --passed codex/${astra!.model}/${astra!.effort}=limited`,
	);
	expect(excluded).toHaveLength(1);
	// Antigravity's quota ranks nothing until it runs out, which excludes the host with no other entry.
	spyOn(models, "questWriters").mockReturnValue({ role: "advice", arm: null, cohort: null, models: [neon!] });
	const left = (host: string, load: number, quota?: number) =>
		probed(host, { load, ...(quota !== undefined && { quota: { agy: percent(quota) } }) });
	const spread = fleetOf([left("unknown", 0), left("some", 1, 40), left("out", 0, 0), left("most", 20, 90)]);
	expect(spread.names).toEqual(["unknown", "some", "most"]);
	expect(spread.excluded).toEqual(["out: no entry can run: agy limited"]);
});

test("a quest's hosts exclude any other platform, and one nobody can tell", () => {
	const hosts = "\n## Hosts\n\n- linux - KVM\n- aarch64 - NEON\n- nix\n";
	const { names, excluded } = fleetOf(
		[
			probed("arm", { arch: "aarch64" }),
			probed("x64"),
			probed("mac", { os: "macos", arch: "aarch64" }),
			probed("bare", { arch: "aarch64", nix: false }),
			{ host: "down", probe: null, error: "refused" },
		],
		hosts,
	);
	expect(names).toEqual(["arm"]);
	expect(excluded).toEqual([
		"x64: is x86_64, not aarch64",
		"mac: runs macos, not linux",
		"bare: has no nix",
		"down: unknown whether it meets the quest's hosts: refused",
	]);
});

test("each action counts on its first host before the next is ranked, and only dispatches get a fleet", () => {
	const docs = tree({ "a.md": "", "b.md": "", "c.md": "", "d.md": "" });
	const probes = [probed("one", { headroom: 8 }), probed("two")];
	const pulls = [pull({ mergeable: "conflicting" }, 1), pull({ branch: "x/y" }, 2)];
	const found = rankFleet(plan(facts({ docs, pulls, claims: [] })), probes).map((action) =>
		described(nextAction, action),
	);
	expect(found.map(({ action, fleet }) => `${action} ${fleet?.ranked[0]?.host ?? "-"}`)).toEqual([
		"merge_candidate -",
		"dispatch_iterate one",
		"dispatch_start one",
		"dispatch_start two",
		"dispatch_start two",
		"dispatch_start two",
	]);
	expect(found[1]!.fleet!.ranked[0]).toMatchObject({
		entry: 0,
		routeCommand: expect.stringMatching(/ --size XS .* --role iterating$/),
	});
	// A review has no size to pick a model by.
	const [review] = rankFleet(plan(facts({ pulls: [pull({ reviewRecord: null })] })), probes);
	expect(review).toMatchObject({
		action: "dispatch_review",
		fleet: { ranked: [{ entry: null, routeCommand: null }, {}] },
	});
	expect(nextLine(found[1]!)).toEndWith("\thosts one, two");
	// The caller's probes are its own.
	expect(probes[0]!.probe!.pending).toBe(0);
});

test("a batch fills the first host's CPU slots or memory, whichever runs out first, then the next", () => {
	const docs = tree(Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => [`${name}.md`, ""])));
	const first = (probes: ProbedHost[]) => rankFleet(starts(docs), probes).map(({ fleet }) => fleet!.ranked[0]!.host);
	const cpu = (budget: number, running = 0, queued = 0) => ({
		budget,
		running: running / 4,
		runningCpu: running,
		queued: queued / 4,
		queuedCpu: queued,
		backlog: false,
		pressure: null,
	});
	// Each agent takes 4 CPUs and 4 GiB. The second host is idle and larger throughout.
	const large = probed("large");
	const placed = (count: number) => Array.from({ length: 5 }, (_, i) => (i < count ? "small" : "large"));
	expect(first([probed("small", { cpu: cpu(12) }), large])).toEqual(placed(3));
	expect(first([probed("small", { headroom: 8 }), large])).toEqual(placed(2));
	// Running, queued, and pending work already holds slots.
	expect(first([probed("small", { cpu: cpu(20, 4, 4), pending: 1 }), large])).toEqual(placed(2));
	// Pending agents alone can hold every slot before the first action, though the probe calls the host ready.
	expect(first([probed("small", { cpu: cpu(20), pending: 5 }), large])).toEqual(placed(0));
	// Once every host is full, the listed order holds again.
	expect(first([probed("small", { cpu: cpu(4) }), probed("large", { headroom: 4 })])).toEqual([
		"small",
		"large",
		"small",
		"small",
		"small",
	]);
});

test("every host is probed at once, through a login shell first, and a failure is that host's alone", async () => {
	const snapshot = JSON.stringify(probed("x").probe);
	const calls: string[] = [];
	const found = await probeFleet(
		["local", "sh", "cmd", "down", "old", "hung", "noisy"],
		{},
		{
			local: async () => probed("local").probe!,
			remote: async (host, command) => {
				const login = command.startsWith("exec ");
				calls.push(`${host} ${login ? "login" : "plain"}`);
				if (host === "down") return { code: 255, stdout: "", stderr: "** warning\nssh: Connection refused\n" };
				if (host === "hung") return { code: null, stdout: "", stderr: "no answer within 30s" };
				if (host === "old") return { code: 0, stdout: "{}\n", stderr: "" };
				if (host === "cmd" && login) return { code: 1, stdout: "", stderr: "'exec' is not recognized" };
				return { code: 0, stdout: `${host === "noisy" ? "Welcome!\r\n" : ""}${snapshot}\r\n`, stderr: "" };
			},
		},
	);
	expect(found.map(({ host, error }) => [host, error])).toEqual([
		["local", null],
		["sh", null],
		["cmd", null],
		["down", "ssh: Connection refused"],
		["old", expect.stringContaining("upgrade quest there")],
		["hung", "no answer within 30s"],
		["noisy", null],
	]);
	expect(calls.sort()).toEqual(
		["cmd login", "cmd plain", "down login", "hung login", "noisy login", "old login", "sh login"].sort(),
	);
	expect(hostList("local, me@box")).toEqual(["local", "me@box"]);
	for (const list of ["", "local,", "-oProxyCommand=x", "a,a", "a b"]) expect(() => hostList(list)).toThrow();
});

/** `waiting`'s base entries, with `evidence` on the waits of `cleared` quests. */
const listed = (docs: Doc[], cleared: string[] = []): WaitingQuest[] =>
	waiting(docs, TODAY).map((quest) => ({
		...quest,
		waits: quest.waits.map((wait) => ({ ...wait, evidence: cleared.includes(quest.path!) ? stale.evidence : [] })),
	}));

test("a draft blocked for over a week is parked, unless it waits on a decision or its wait cleared", () => {
	const week = 7 * 86_400_000;
	const now = Date.parse(LATER) + week + 1;
	const ACTION = "- Maintainer (action): plug it in";
	const parks = "dispatch_iterate: stale_blocked_draft";
	expect(decide(waits(ACTION), { now })).toBe(parks);
	expect(decide(waits(ACTION), { now: now - 1 })).toBe("ask_human: maintainer_wait");
	expect(decide(waits("- Maintainer (PC): log in\n- moq-dev/moq: a release"), { now })).toBe(parks);
	expect(decide(waits("- moq-dev/moq: a release"), { now })).toBe(parks);
	expect(decide(waits(`${ACTION}\n${DECISION}`), { now })).toBe("ask_human: maintainer_wait");
	expect(decide(waits("- Maintainer: a question"), { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits("- x: y"), waits: [stale] }, { now })).toBe("dispatch_iterate: cleared_wait [wait_cleared]");
	expect(decide({ ...waits(ACTION), draft: false }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), from: "me/r" }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), branch: "feat/x" }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), parkable: false }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), holds: [hold], idleReason: "held" }, { now })).toBe("wait: held [stale_hold]");

	const parking = pull({ branch: "quest-park/m0-a-1", body: `Supersedes: #1 (head ${HEAD})`, routine: "park" }, 2);
	const actions = plan(facts({ now, pulls: [pull(waits(ACTION)), parking] }));
	expect(actions.map(({ action, pr }) => [action, pr!.at(-1)])).toEqual([
		["merge_candidate", "2"],
		["wait", "1"],
	]);
	expect(actions[1]!.reasons).toEqual([{ code: "parking", detail: parking.sweep.url }]);
	// A decision added since still asks, a wait that cleared since is verified, and a push since needs the park run again.
	const first = (draft: object) =>
		plan(facts({ now: now - 1, pulls: [pull({ ...waits(ACTION), ...draft }), parking] })).find(({ pr }) =>
			pr?.endsWith("/1"),
		)!.reasons[0]!.code;
	expect(first(waits(`${ACTION}\n${DECISION}`))).toBe("maintainer_wait");
	expect(first({ ...waits("- x: y"), waits: [stale] })).toBe("cleared_wait");
	const { body } = parking.pull;
	parking.pull.body = body.replace(HEAD, OLD);
	expect(first({})).toBe("stale_blocked_draft");
	parking.pull.body = body;
	// A park cut short leaves its own PR a draft, which only a rerun finishes. The sweep reads it as held, with no status.
	parking.sweep.draft = true;
	parking.status = null;
	expect(first({})).toBe("stale_blocked_draft");
});

test("a start this host cannot take stays a start, naming the mismatch an epic's Hosts makes too", () => {
	const docs = [
		...tree({ "mac.md": "\n## Hosts\n\n- macos\n", "any.md": "" }),
		parse("quest/m0/epic/README.md", "# Epic\n\n## Goal\n\nX.\n\n## Hosts\n\n- windows\n"),
		parse("quest/m0/epic/one.md", "# [S] One\n\n## Goal\n\nX.\n\n## Hosts\n\n- windows\n- linux\n"),
	];
	const starts = plan(facts({ docs, claims: [] })).filter((item) => item.action === "dispatch_start");
	expect(starts.map(({ quest, localHostMismatch }) => [quest, localHostMismatch])).toEqual([
		["quest/m0/any.md", null],
		["quest/m0/epic/one.md", "runs linux, not windows, as ## Hosts of quest/m0/epic/README.md requires"],
		["quest/m0/mac.md", "runs linux, not macos, as ## Hosts of quest/m0/mac.md requires"],
	]);
	expect(starts[1]!.hosts).toEqual({ os: ["windows"], arch: [], nix: false });
	expect(nextLine(starts[2]!)).toContain("; not here: runs linux, not macos");
});

test("base waits ask, wait, or start once every reference on the quest and its epics went stale", () => {
	const wait = (item: string) => `\n## Waiting\n\n${item}\n`;
	const docs = [
		...tree({
			"ask.md": wait(DECISION),
			"out.md": wait("- moq-dev/moq: a release"),
			"step.md": wait("- Maintainer (action): log in"),
		}),
		parse("quest/m0/epic/README.md", `# Epic\n\n## Goal\n\nAll.\n${wait("- moq-dev/moq: the API")}`),
		parse("quest/m0/epic/child.md", `# [S] Child\n\n## Goal\n\nWork.\n${wait("- moq-dev/web: the port")}`),
	];
	const of = (cleared: string[], afk = false) =>
		plan(facts({ docs, waiting: listed(docs, cleared), afk })).map((item) =>
			[item.action, item.quest, item.action === "ask_human" ? item.afk : null].filter(Boolean).join(" "),
		);
	const waited = ["wait quest/m0/epic/child.md", "wait quest/m0/out.md", "wait quest/m0/epic/README.md"];
	const asked = ["ask_human quest/m0/ask.md", "ask_human quest/m0/step.md"];
	expect(of([])).toEqual([...asked, ...waited]);
	expect(of([], true).slice(0, 2)).toEqual(["ask_human quest/m0/ask.md decide", "ask_human quest/m0/step.md hold"]);
	// The epic still holds its child.
	expect(of(["quest/m0/epic/child.md"])).toEqual([...asked, ...waited]);
	expect(of(["quest/m0/epic/child.md", "quest/m0/epic/README.md", "quest/m0/out.md"])).toEqual([
		...asked,
		"dispatch_start quest/m0/epic/child.md",
		"dispatch_start quest/m0/out.md",
		"wait quest/m0/epic/README.md",
	]);
	const [start] = plan(facts({ docs, waiting: listed(docs, ["quest/m0/out.md"]) })).filter(
		({ action }) => action === "dispatch_start",
	);
	expect(start).toMatchObject({
		cleared: true,
		arm: null,
		cohort: null,
		models: expect.arrayContaining([
			expect.objectContaining({ routeCommand: expect.stringMatching(/ --role implementing --excluded s-astra-opus$/) }),
		]),
		judge: [{ gate: "wait_cleared" }],
		waits: [{ party: "moq-dev/moq" }],
	});
	// A wait the evidence pass lost never reads as cleared.
	expect(plan(facts({ docs, waiting: [] })).filter(({ action }) => action === "dispatch_start")).toEqual([]);
	// A cleared advice quest still routes on the advice ladder (Neon/Opus, never Codex/Astra).
	const adviceDocs = tree({ "out.md": "\n## Role\n\n- advice\n\n## Waiting\n\n- moq-dev/moq: release\n" }, "M");
	const [clearedAdvice] = plan(facts({ docs: adviceDocs, waiting: listed(adviceDocs, ["quest/m0/out.md"]) })).filter(
		({ action }) => action === "dispatch_start",
	);
	expect(clearedAdvice).toMatchObject({
		cleared: true,
		role: "advice",
		models: models.ADVICE.M.map((each) => expect.objectContaining(each)),
	});
});

test("finishing outranks starting, the longest idle PR leads, and stalling waits are asked first", () => {
	const docs = tree({
		"a.md": "",
		"gate.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"idle.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"next.md": "\n## Required\n\n- [Gate](/quest/m0/gate.md) - first\n",
		"new.md": "",
		"orphan.md": "",
	});
	const pulls = [
		pull({ mergeable: "conflicting", idleSince: LATER }, 1),
		pull({ mergeable: "conflicting", idleSince: AT }, 2),
		pull({ afkUnsure: 1 }, 3),
		pull({}, 4),
		pull({ reviewRecord: null }, 5),
	];
	const claims = [{ branch: "quest/m0/orphan", url: null }, ...facts().claims];
	const order = plan(facts({ docs, pulls, claims, waiting: listed(docs) }));
	expect(order.map((item) => `${item.action} ${item.pr?.split("/").at(-1) ?? item.quest}`)).toEqual([
		"merge_candidate 4",
		"dispatch_iterate 2",
		"dispatch_iterate 1",
		"dispatch_review 5",
		"ask_human quest/m0/gate.md",
		"ask_human 3",
		"ask_human quest/m0/idle.md",
		"dispatch_start quest/m0/new.md",
		"wait quest/m0/orphan.md",
	]);
});

test("without the base's quests, as when they are invalid, PRs still get their actions", () => {
	const pulls = [pull({}, 1), pull({ mergeable: "conflicting" }, 2)];
	const found = plan(facts({ docs: [], pulls }));
	expect(found.map(({ action, quest }) => [action, quest])).toEqual([
		["merge_candidate", null],
		["dispatch_iterate", null],
	]);
	expect(found[0]!.judge.map(({ gate }) => gate)).toContain("untracked_feature");
});

/** Kixel Quest's record of a PR whose last run left findings of `severities` open. */
function recorded(severities: ("low" | "medium" | "high")[], arm: "A" | "B" | null = null): RecordedPull {
	const finding = (severity: "low" | "medium" | "high", index: number, open = true) => ({
		turn: "claude:s:1",
		finding: index + 1,
		severity,
		file: "a.ts",
		line: 1,
		title: "t",
		body: "b",
		open,
		outcome: null,
		reason: null,
		carriedTo: null,
	});
	const attempt = (findings: ReturnType<typeof finding>[]) => ({
		level: "M" as const,
		seats: [{ id: "claude:s:1", seat: "pick" as const, score: 5, open: true, findings }],
		handBack: false,
	});
	const fixed = finding("high", severities.length, false);
	return {
		writers: { models: [], arm, cohort: arm && "m-try" },
		// Only the last run's open findings are work left.
		progress: {
			attempts: [attempt([finding("high", 0)]), attempt([...severities.map((each, i) => finding(each, i)), fixed])],
			skipped: false,
		},
	};
}

/** The `dispatch_iterate` of a PR on a quest of `size`. */
function iterate(given: Given, quest: Size = "M") {
	const [item] = plan(facts({ docs: tree({ "a.md": "" }, quest), pulls: [pull(given)] }));
	if (item?.action !== "dispatch_iterate") throw new Error(`expected an iterate, got ${item?.action}`);
	return item;
}

test("an iterate is sized by the work left on its PR, never above L", () => {
	const failing = (...names: string[]) => ({ checks: { failing: names.map((name) => check(name)) } });
	const open = (...severities: ("low" | "medium" | "high")[]) => ({
		...failing("quest review"),
		reviewRecord: null,
		recorded: recorded(severities),
	});
	const ended = { holds: [hold], idleReason: "abandoned" as const };
	const sizes: [string, Given, Size, Size][] = [
		["a conflict", { mergeable: "conflicting" }, "L", "XS"],
		["an ended hold on a reviewed head", ended, "L", "XS"],
		["an ended hold on unreviewed work", { ...ended, reviewRecord: null }, "L", "L"],
		["a formatting check", failing("Format"), "L", "XS"],
		["one check", failing("Build"), "L", "S"],
		["a conflict and one check", { mergeable: "conflicting", ...failing("Build") }, "L", "S"],
		["three checks", failing("Build", "Test", "Lint"), "S", "M"],
		["two small findings", open("medium", "low"), "L", "S"],
		["three findings", open("medium", "medium", "low"), "L", "L"],
		["a high finding", open("high"), "XL", "L"],
		["a high finding on a small quest", open("high"), "XS", "M"],
		["findings nothing records", { ...failing("quest review"), reviewRecord: null }, "L", "M"],
		[
			"two threads that are also signals",
			{
				resolvesThreads: true,
				threads: [thread, { ...thread, url: `${thread.url}2` }],
				signals: [thread.url, `${thread.url}2`].map((url) => ({ ...signal, kind: "finding" as const, url })),
			},
			"L",
			"S",
		],
		["a cleared wait on a reviewed head", { ...waits("- o/r: #1 lands"), waits: [stale] }, "L", "S"],
		[
			"a cleared wait on unreviewed work",
			{ ...waits("- o/r: #1 lands"), waits: [stale], reviewRecord: null },
			"L",
			"L",
		],
		["a landing stopped by a conflict", stopped("merge_conflict"), "L", "XS"],
		["a landing stopped by a check", stopped("failed_checks"), "L", "S"],
	];
	expect(sizes.map(([name, given, quest]) => [name, iterate(given, quest).size])).toEqual(
		sizes.map(([name, , , size]) => [name, size]),
	);
});

test("an iterate lists its size's models, a running arm's entry first with its cohort", () => {
	const conflict = { mergeable: "conflicting" as const };
	const plain = iterate({ ...conflict, recorded: recorded([], "B") });
	// An ended cohort's arm runs the size's own list.
	expect(plain).toMatchObject({ size: "XS", arm: null, cohort: null });
	expect(plain.models).toEqual(
		models.WRITERS.XS.map((each) => ({ ...each, routeCommand: routeLine("XS", each, { role: "iterating" }) })),
	);
	const entry = models.WRITERS.M[1]!;
	spyOn(models, "armEntry").mockReturnValue(entry);
	const armed = iterate({ ...conflict, recorded: recorded([], "B") });
	expect(armed).toMatchObject({ size: "XS", arm: "B", cohort: "m-try" });
	const [first, ...rest] = armed.models.map(({ routeCommand }) => routeCommand);
	expect(first).toBe(routeLine("XS", entry, { role: "iterating", arm: "B", cohort: "m-try" }));
	expect(rest).toEqual(
		models.WRITERS.XS.filter((each) => !models.sameEntry(each, entry)).map((each) =>
			routeLine("XS", each, { role: "iterating", arm: "B", cohort: "m-try" }),
		),
	);
	expect(iterate(conflict)).toMatchObject({ arm: null, cohort: null });
	// An iterate on an advice quest stays on the advice ladder with no arm, never Codex/Astra.
	const [adviceIterate] = plan(
		facts({
			docs: tree({ "a.md": "\n## Role\n\n- advice\n" }, "M"),
			pulls: [pull({ branch: "quest/m0/a", ...conflict, recorded: recorded([], "B") })],
		}),
	);
	expect(adviceIterate).toMatchObject({
		action: "dispatch_iterate",
		size: "XS",
		arm: null,
		cohort: null,
		models: models.ADVICE.XS.map((each) => ({ ...each, routeCommand: routeLine("XS", each, { role: "iterating" }) })),
	});
});

test("a body read before the head moved never decides with the newer head's status", () => {
	const state = pull();
	state.pull.sha = OLD;
	expect(plan(facts({ pulls: [state] }))[0]).toMatchObject({ action: "wait", reasons: [{ code: "head_moved" }] });
});

test("plain output keeps one line per action", () => {
	const [item] = plan(facts({ pulls: [pull({ checks: { failing: [check("a\nb")] } })] }));
	expect(nextLine(item!)).toBe("dispatch_iterate\thttps://github.com/o/r/pull/1\tfailed_checks (a\\nb)\t-");
});

test("held forks count toward both caps only for verified writers, without reading full statuses", async () => {
	const repo = Tree.committed();
	const base = commit(repo.path, { "quest.toml": "[repo]\nmax_open_drafts = 3\n" });
	const sweeps = ["writer", "writer", "reader", "unknown", "queued", "bot[bot]", null].map(
		(author, i) => heldDraft({ sweep: { author, afkUnsure: 1, inMergeQueue: author === "queued" } }, i + 1).sweep,
	);
	const open = sweeps.map(({ number, url }) => ({
		number,
		url,
		branch: `feat/${number}`,
		base: "main",
		head: "fork/r",
		draft: true,
		created: 0,
		updated: 0,
		handedBack: false,
		body: "",
	}));
	spyOn(files, "openPullFilesAndPulls").mockResolvedValue({
		files: sweeps,
		pulls: open.map((pull, index) => ({ pull, author: sweeps[index]!.author ?? null })),
	});
	spyOn(github, "held").mockResolvedValue({ claims: [], landed: new Map() });
	const permissions: string[] = [];
	const client = {
		deps: {},
		viewer: async () => "writer",
		request: async (path: string) => {
			permissions.push(path);
			if (path.includes("/unknown/")) return Response.json({ message: "forbidden" }, { status: 403 });
			return Response.json({ permission: path.includes("/writer/") ? "write" : "read" });
		},
	};
	const repository = { owner: "o", repo: "r" };
	const read = (wipCap: boolean) =>
		gather(
			repo.path,
			{ github: { repository, head: repository, client } } as unknown as Upstream,
			{ base, branches: new Map(), docs: tree({ "x.md": "", "y.md": "", "z.md": "" }) },
			{ afk: false, wipCap, today: TODAY, now: Date.parse(LATER), host: facts().host, only: null },
			{ reader: async () => client } as unknown as ClaimDependencies & PrStateDependencies,
		);
	const found = await read(true);
	const starts = (input: NextFacts) => plan(input).filter(({ action }) => action === "dispatch_start").length;
	expect(starts(found)).toBe(1);
	expect(starts({ ...found, wip: { maxWaitingPrs: 2, maxOpenDrafts: 0 } })).toBe(0);
	expect(starts({ ...found, wip: { maxWaitingPrs: 3, maxOpenDrafts: 0 } })).toBe(3);
	expect(found.pulls.every(({ status }) => status === null)).toBe(true);
	expect(starts(await read(false))).toBe(3);
	expect(permissions.sort()).toEqual([
		"/repos/o/r/collaborators/reader/permission",
		"/repos/o/r/collaborators/unknown/permission",
		"/repos/o/r/collaborators/writer/permission",
	]);
});

test("PRs asked for by name get the same actions, with their status, and nothing else", () => {
	const states = [
		pull({ branch: "quest/m0/a", mergeable: "conflicting" }, 1),
		pull({ branch: "feat/x" }, 2),
		pull({ sweep: { idleReason: "held", draft: true }, branch: "quest/m0/b" }, 3),
	].map((state, i) =>
		i === 2 ? { ...state, shown: state.status!, status: null } : { ...state, shown: state.status! },
	);
	const docs = tree({ "a.md": "\n## Hosts\n\n- macos\n", "b.md": "", "c.md": "" });
	const all = plan(facts({ docs, pulls: states.map(({ shown: _, ...state }) => state) }));
	const named = plan(facts({ docs, pulls: states, only: [1, 3] }));
	expect(all.some(({ action }) => action === "dispatch_start")).toBe(true);
	expect(named.map(({ pr, quest, action }) => [pr, quest, action])).toEqual([
		["https://github.com/o/r/pull/1", "quest/m0/a.md", "dispatch_iterate"],
		["https://github.com/o/r/pull/3", "quest/m0/b.md", "wait"],
	]);
	for (const { status, ...item } of named) {
		expect(status).toEqual(states.find(({ sweep }) => sweep.url === item.pr)!.shown);
		expect(all.find(({ pr }) => pr === item.pr)).toMatchObject(item);
	}
});

test("gather reads a status only for PRs the sweep leaves open, and the base's own workflows and rules", async () => {
	const repo = Tree.committed();
	const base = commit(repo.path, {
		".github/workflows/queue.yml": QUEUE_WORKFLOW,
		".github/workflows/notes.md": "not a workflow",
		"quest.toml": '[repo]\nauto_merge = false\nmax_open_drafts = 3\ninclude = ["ci/quest.toml"]\n',
		"ci/quest.toml": '[tests.a]\ntier = "pr"\nrun = "a"\n',
	});
	// An uncommitted workflow never decides.
	repo.write(".github/workflows/pull.yml", PULL_WORKFLOW);
	const sweeps = [
		pull({}, 1).sweep,
		{ ...pull({}, 2).sweep, inMergeQueue: true },
		{ ...pull({}, 3).sweep, idleReason: "held" as const },
		pull({}, 4).sweep,
		pull({}, 5).sweep,
	];
	const body = "## Waiting\n\n- o/r: #9 lands\n";
	// PR 5 closed between the two reads.
	const open = [1, 2, 3, 4].map((number) => ({
		number,
		url: `https://github.com/o/r/pull/${number}`,
		branch: `feat/${number}`,
		base: "main",
		head: "o/r",
		draft: number === 4,
		created: 0,
		updated: 0,
		handedBack: number === 4,
		body: number === 4 ? body : "",
	}));
	const asked: number[] = [];
	const authors = new Map(sweeps.map(({ number, author }) => [number, author ?? null]));
	spyOn(files, "openPullFilesAndPulls").mockImplementation(async () => ({
		files: sweeps,
		pulls: open.map((pull) => ({ pull, author: authors.get(pull.number) ?? null })),
	}));
	spyOn(github, "held").mockImplementation(async () => ({ claims: [], landed: new Map() }));
	spyOn(status, "pullRequestStatuses").mockImplementation(async (pulls) => {
		asked.push(...pulls.map(({ number }) => number));
		return pulls.map(({ number }) => pull({}, number).status!);
	});
	const json = (value: unknown) => new Response(JSON.stringify(value));
	const client = {
		viewer: async () => "writer",
		all: async (path: string) => {
			expect(path).toBe(`/repos/o/r/commits/${HEAD}/statuses?per_page=100`);
			return history;
		},
		request: async (path: string) =>
			path.includes("/rules/branches/")
				? json([{ type: "pull_request", parameters: { required_review_thread_resolution: true } }])
				: json({ protected: false }),
		graphql: async () => ({
			repository: { n9: { __typename: "PullRequest", merged: true, state: "MERGED", mergedAt: AT, closedAt: AT } },
		}),
	};
	const repository = { owner: "o", repo: "r" };
	const up = {
		git: "origin",
		push: "origin",
		github: {
			client,
			repository,
			repositoryId: 9,
			head: repository,
			defaultBranch: "main",
			push: true,
			prefix: "",
		},
	} as unknown as Upstream;
	const docs = tree({ "out.md": "\n## Waiting\n\n- o/r: #9 lands\n" });
	const refs: unknown[] = [];
	const warnings: string[] = [];
	const gathered = (respond: () => Response, env: NodeJS.ProcessEnv, wipCap = true) =>
		gather(
			repo.path,
			up,
			{ base, branches: new Map(), docs },
			{ afk: false, wipCap, today: TODAY, now: Date.parse(LATER), host: facts().host, only: null },
			{
				reader: async () => client,
				warn: (line: string) => warnings.push(line),
				env,
				fetch: async (_url: string, init: RequestInit) => {
					refs.push(JSON.parse(String(init.body)));
					return respond();
				},
			} as unknown as ClaimDependencies & PrStateDependencies,
		);
	const ingest = { QUEST_INGEST_URL: "https://kixel.test", QUEST_INGEST_TOKEN: "ingest" };
	const known = recorded(["low"], "B");
	const failing = { checks: { failing: [check("quest review")] } };
	const stalled = structuredClone(known);
	stalled.progress.attempts = [1, 2, 3].map((round) => ({
		...known.progress.attempts[0]!,
		seats: [{ ...known.progress.attempts[0]!.seats[0]!, id: `claude:s${round}:${round}` }],
	}));
	const answer = { holds: [], writers: [known.writers, known.writers], progress: [known.progress, known.progress] };
	const found = await gathered(() => Response.json(answer), ingest);
	expect(refs).toEqual([{ pulls: [1, 4].map((number) => ({ repositoryId: 9, number })) }]);
	expect(found.pulls.map(({ recorded }) => recorded)).toEqual([known, null, null, known]);
	expect(warnings).toEqual([]);
	expect(found.wip).toEqual({ maxWaitingPrs: 5, maxOpenDrafts: 3 });
	// Without an answer or a token, the plan goes on without records.
	const down = await gathered(() => new Response("maintenance", { status: 503 }), ingest);
	expect(down.pulls.every(({ recorded }) => recorded === null)).toBe(true);
	const refused = await gathered(() => new Response("unauthorized", { status: 401 }), ingest);
	expect(refused.pulls.every(({ recorded }) => recorded === null)).toBe(true);
	expect(warnings).toEqual([
		expect.stringContaining("HTTP 503: maintenance"),
		expect.stringContaining("HTTP 401: unauthorized"),
	]);
	const uncapped = await gathered(() => Response.json(answer), { XDG_CONFIG_HOME: tempDir() }, false);
	expect(uncapped.wip).toBeNull();
	expect(refs).toHaveLength(3);
	asked.splice(2);
	expect(asked).toEqual([1, 4]);
	expect(found.pulls.map(({ sweep, status }) => [sweep.number, status !== null])).toEqual([
		[1, true],
		[2, false],
		[3, false],
		[4, true],
	]);
	expect(found.pulls[0]).toMatchObject({
		resolvesThreads: true,
		workflows: [QUEUE_WORKFLOW.trim()],
		optOut: "the base's quest.toml sets [repo] auto_merge = false",
		routine: null,
	});
	expect(found.pulls[3]!.waits).toMatchObject([{ party: "o/r", evidence: [{ kind: "pr-merged", ref: "o/r#9" }] }]);
	// Only a failing review whose recorded rounds stalled reads the PR's comments, and only rounds since the last count.
	const comments = spyOn(trust, "writerComments").mockResolvedValue([]);
	// Every round reviewed one head, of which GraphQL names only the newest status.
	const at = (day: number, state: string) => ({
		context: "quest review",
		state,
		created_at: `2026-12-${day}T00:00:00Z`,
	});
	const history = [23, 22, 21].map((day) => at(day, "failure"));
	spyOn(trust, "reviewStatuses").mockResolvedValue([
		{ oid: HEAD, status: { state: "FAILURE", createdAt: "2026-12-23T00:00:00Z" } },
	]);
	spyOn(status, "pullRequestStatuses").mockImplementation(async (pulls) => {
		asked.push(...pulls.map(({ number }) => number));
		return pulls.map(({ number }) => pull(number === 1 ? failing : {}, number).status!);
	});
	const stalls = async (progress: RecordedPull["progress"]) => {
		const answer = { holds: [], writers: [known.writers, known.writers], progress: [progress, progress] };
		return (await gathered(() => Response.json(answer), ingest)).pulls.map(({ stall }) => stall);
	};
	expect(await stalls(known.progress)).toEqual([null, null, null, null]);
	expect(comments).not.toHaveBeenCalled();
	const why = "findings stayed open for 3 rounds in a row";
	expect(await stalls(stalled.progress)).toEqual([why, null, null, null]);
	expect(comments).toHaveBeenCalledTimes(1);
	for (const [day, stall] of [
		[20, why],
		[21, null],
	] as const) {
		comments.mockResolvedValue([{ login: "writer", at: `2026-12-${day}T12:00:00Z`, body: "Keep going." }]);
		expect((await stalls(stalled.progress))[0]).toBe(stall);
	}
	comments.mockResolvedValue([]);
	// An acceptance after the first round leaves two.
	history.splice(2, 0, { ...at(21, "success"), created_at: "2026-12-21T12:00:00Z" });
	expect((await stalls(stalled.progress))[0]).toBeNull();
	expect(found.waiting.map(({ path, pr }) => [path, pr])).toEqual([["quest/m0/out.md", null]]);
	expect(found).toMatchObject({ repository: "o/r", viewer: "writer", push: true });
	// Asked for by name, it reads those PRs, the statuses the sweep settles included, and no quest's waits or claims.
	const sweep = spyOn(files, "openPullFilesAndPulls").mockClear();
	const holders = spyOn(github, "held").mockClear();
	const reads: number[][] = [];
	const parking = {
		...open[0]!,
		number: 6,
		url: "https://github.com/o/r/pull/6",
		branch: "quest-park/m0-out-8",
		body: `Supersedes: #8 (head ${HEAD})`,
	};
	const draft = { ...open[3]!, number: 8, url: "https://github.com/o/r/pull/8", branch: "quest/m0/out" };
	const listed = [...open, parking, draft];
	spyOn(files, "namedPullFiles").mockImplementation(async (_github, _repository, numbers) => {
		reads.push([...numbers]);
		return numbers
			.filter((number) => listed.some((each) => each.number === number))
			.map((number) => sweeps[number - 1] ?? pull({}, number).sweep);
	});
	spyOn(github, "namedPullRequests").mockImplementation(async (_github, _repository, numbers) =>
		listed.filter(({ number }) => numbers.includes(number)),
	);
	const between = spyOn(github, "pullsBetween").mockImplementation(async () => [6]);
	let env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: tempDir() };
	const naming = async (...numbers: number[]) => {
		asked.length = 0;
		reads.length = 0;
		warnings.length = 0;
		return gather(
			repo.path,
			up,
			{ base, branches: new Map(), docs },
			{
				afk: false,
				wipCap: true,
				today: TODAY,
				now: Date.parse(LATER),
				host: facts().host,
				only: numbers.map((number) => ({ owner: "O", repo: "r", number })),
			},
			{
				reader: async () => client,
				warn: (line: string) => warnings.push(line),
				env,
				fetch: async () => Response.json({ holds: [], writers: [known.writers], progress: [stalled.progress] }),
			} as never,
		);
	};
	const one = await naming(1, 3, 5, 1);
	expect(reads).toEqual([[1, 3, 5]]);
	expect(asked).toEqual([1, 3]);
	expect(one.pulls.map(({ sweep, status, shown }) => [sweep.number, status !== null, shown !== undefined])).toEqual([
		[1, true, true],
		[3, false, true],
	]);
	expect(warnings).toEqual(["https://github.com/o/r/pull/5 is not open"]);
	expect(one).toMatchObject({ only: [1, 3, 5], docs, claims: [], waiting: [] });
	expect(sweep).not.toHaveBeenCalled();
	expect(holders).not.toHaveBeenCalled();
	// A held PR named first leaves the stalled one after it matched with its own status.
	history.splice(2, 1);
	const unnamed = env;
	env = ingest;
	expect((await naming(3, 1)).pulls.map(({ sweep, stall }) => [sweep.number, stall])).toEqual([
		[3, null],
		[1, why],
	]);
	env = unnamed;
	// A parking PR and the draft it parks each bring the other in, since either decides the other's action.
	expect((await naming(6)).pulls.map(({ sweep }) => sweep.number)).toEqual([6, 8]);
	expect(between).not.toHaveBeenCalled();
	expect((await naming(8)).pulls.map(({ sweep }) => sweep.number)).toEqual([8, 6]);
	expect(between.mock.calls[0]!.slice(1)).toEqual([repository, "quest-park/", "-8"]);
	// Renamed files resolve their previous paths via headPaths only when the sweep reports a rename.
	const headPathsSpy = spyOn(files, "headPaths").mockResolvedValue(["docs/old.md", "AGENTS.md"]);
	const previousChanges = sweeps[0]!.changes;
	const previousFiles = sweeps[0]!.files;
	sweeps[0]!.files = ["docs/old.md"];
	sweeps[0]!.changes = { "docs/old.md": "renamed" };
	const renamedRun = await naming(1);
	expect(headPathsSpy).toHaveBeenCalledTimes(1);
	expect(renamedRun.pulls[0]!.renamedFrom).toEqual(["AGENTS.md"]);
	headPathsSpy.mockResolvedValueOnce(null);
	expect((await naming(1)).pulls[0]!.renamedFrom).toBeNull();
	sweeps[0]!.files = previousFiles;
	sweeps[0]!.changes = previousChanges;
	headPathsSpy.mockClear();
	await naming(1);
	expect(headPathsSpy).not.toHaveBeenCalled();
	await expect(
		gather(
			repo.path,
			up,
			{ base, branches: new Map(), docs },
			{ afk: false, wipCap: true, only: [{ owner: "x", repo: "r", number: 1 }] } as never,
			{
				reader: async () => client,
			} as never,
		),
	).rejects.toThrow("x/r#1 is not in o/r");
	await expect(
		gather(
			repo.path,
			{ ...up, github: null },
			{ base, branches: new Map(), docs },
			{ afk: false, wipCap: true, today: TODAY, now: 0, host: facts().host, only: null },
			{} as never,
		),
	).rejects.toThrow("not on GitHub");
});
