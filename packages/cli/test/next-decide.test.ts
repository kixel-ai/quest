// The action `quest next` gives one PR from its status.

import { afterEach, expect, mock, test } from "bun:test";
import { handBackWaits } from "@kixel-ai/quest-core/pr-body";
import { back } from "../src/pr/back";
import { reporter } from "../src/pr/next/checks";
import type { PullState } from "../src/pr/next/gather";
import {
	AT,
	armed,
	check,
	DECISION,
	decide,
	facts,
	type Given,
	HEAD,
	hold,
	OLD,
	PULL_WORKFLOW,
	plan,
	pull,
	QUEUE_WORKFLOW,
	reader,
	signal,
	stale,
	stopped,
	thread,
	waits,
} from "./next-fixture";

afterEach(() => {
	mock.restore();
});
const bot = { author: { login: "dependabot", access: "read" as const }, securityPassExempt: true };

test("a PR that passes every mechanical gate is a merge candidate, never an approved merge", () => {
	const [item] = plan(facts({ pulls: [pull()] }));
	expect(item).toMatchObject({ action: "merge_candidate", quest: "quest/m0/a.md", head: HEAD });
	expect(item!.judge.map(({ gate }) => gate)).toEqual([]);
	expect(item!.judge.every(({ question }) => question.endsWith("?") || question.includes("?"))).toBe(true);
});

test("a newer body with invalid Review content supersedes a clear status in quest next", () => {
	const state = pull({ body: "## Review\n\nNo findings." });
	state.shown = state.status!;
	const [item] = plan(facts({ pulls: [state], only: [1] }));
	expect(item!.status?.decisions).toBe("pending");
	expect(item!.reasons[0]?.code).toBe("decisions_pending");
	expect(item!.reasons[0]?.detail).toContain("No findings.");
	expect(item!.reasons[0]?.detail).toContain("## Validation");
});

test("a title the base does not take goes back to its writer, unless the PR is exempt", () => {
	const action = (set: Partial<PullState["pull"]>, status: Given = {}) => {
		const state = pull(status);
		Object.assign(state.pull, { title: "Add x" }, set);
		state.conventionalTitles = "release-plz.toml";
		const [item] = plan(facts({ pulls: [state] }));
		return `${item!.action}: ${item!.reasons.map(({ code }) => code).join(" ")}`;
	};
	const refused = "dispatch_iterate: conventional_title";
	expect(action({})).toBe(refused);
	expect(action({ title: "feat: add x" })).toBe("merge_candidate: gates_passed");
	expect(action({ branch: "quest-sync/main-to-stable" })).toBe("merge_candidate: gates_passed");
	expect(action({ branch: "quest-sync/main-to-stable", head: "fork/r" })).toBe(refused);
	expect(action({ branch: "release-plz/main" })).toBe("ask_human: release");
	expect(action({ branch: "dependabot/npm/x" }, bot)).not.toContain("conventional_title");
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
	["held", { holds: [hold], idleReason: "held" }, "wait: held"],
	[
		"a draft its starter holds",
		{ draft: true, starterHold: { lastActive: AT, age: "1 day ago", url: "" }, idleReason: "held" },
		"wait: held",
	],
	["moved since the sweep", { head: OLD }, "wait: head_moved"],
	["a required check running", { checks: { pending: [check("CI")] } }, "wait: checks_pending"],
	["an optional check running without a queue", { checks: { pending: [check("CI", false)] } }, "wait: checks_pending"],
	[
		"an optional check running on a queued base",
		{ queued: true, checks: { pending: [check("CI", false)] } },
		"merge_candidate: gates_passed",
	],
	[
		"a PR workflow whose checks have not reported on an ungated base",
		{ workflows: [PULL_WORKFLOW], checks: { passed: 1 } },
		"wait: checks_unreported",
	],
	[
		"a PR workflow whose check passed on an ungated base",
		{ workflows: [PULL_WORKFLOW], checks: { passed: 2 } },
		"merge_candidate: gates_passed",
	],
	[
		"a repository with no workflows on an ungated base",
		{ workflows: [], checks: { passed: 1 } },
		"merge_candidate: gates_passed",
	],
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
		"a review GitHub cannot compare",
		{ reviewRecord: { state: "unknown", head: OLD, askFirst: [] } },
		"dispatch_review: missing_review",
	],
	[
		"a review the clone could not check",
		{ reviewRecord: { state: "unknown", head: OLD, askFirst: [] }, reviewUnread: "no remote" },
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
		{ reviewRecord: { state: "stale", head: OLD, askFirst: [] } },
		"dispatch_review: stale_review",
	],
	[
		"edits since the review of a workflow PR",
		{
			reviewRecord: { state: "stale", head: OLD, askFirst: [] },
			files: [".github/workflows/ci.yml"],
		},
		"dispatch_review: stale_review",
	],
	[
		"edits since a bot PR's review",
		{ ...bot, reviewRecord: { state: "stale", head: OLD, askFirst: [] } },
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
	["a push and rerun since a manual dequeue", stopped("manually_disabled", OLD, true), "ask_human: manual_dequeue"],
	["a comment since a queue failure", stopped("failed_checks"), "dispatch_iterate: landing_stopped"],
	["a rerun since a queue failure", stopped("failed_checks", HEAD, true), "merge_candidate: gates_passed"],
	["a conflict the queue found, since fixed", stopped("merge_conflict", OLD), "merge_candidate: gates_passed"],
	["a queue that found no review", stopped("unreviewed"), "dispatch_review: landing_stopped"],
	["a stop with no known repair", stopped("tree_mismatch"), "ask_human: landing_stopped"],
	["a writer's push since the pick", stopped("head_moved"), "merge_candidate: gates_passed"],
	["a refused restore", stopped("restore_refused"), "ask_human: landing_stopped"],
	["a refused restore and a rerun", stopped("restore_refused", HEAD, true), "ask_human: landing_stopped"],
	["a refused restore with unread pushes", stopped("restore_refused", null), "ask_human: landing_stopped"],
	[
		"a refused restore on an unreviewed, failing head",
		{ ...stopped("restore_refused"), reviewRecord: null, checks: { failing: [check("CI")] } },
		"ask_human: landing_stopped",
	],
	["a branch restored since", stopped("restore_refused", OLD), "merge_candidate: gates_passed"],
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
		"flagged with an uncited maintainer entry",
		{ decisions: "pending", body: "## Review\n\n- pick: a\n\n## Decisions\n\n- Maintainer: keep — fine\n" },
		"ask_human: decisions_pending",
	],
	[
		"flagged with a settling entry for each cited place",
		{
			decisions: "pending",
			body: "## Review\n\n- `pick` `docs/a.md:3`: a\n- `pick` `b.ts:9`: b\n\n## Decisions\n\n- Maintainer: (`docs/a.md:3`) keep\n- Maintainer: b.ts:9 stays\n",
		},
		"merge_candidate: gates_passed",
	],
	[
		"flagged with an orchestrator entry when no Ask first tripped",
		{
			decisions: "pending",
			body: "## Review\n\n- `pick` `b.ts:9`: b\n\n## Decisions\n\n- Orchestrator: b.ts:9 stays\n",
		},
		"merge_candidate: gates_passed",
	],
	[
		"flagged with an orchestrator entry when an Ask first gate tripped",
		{
			decisions: "pending",
			reviewRecord: { state: "current", head: HEAD, askFirst: ["pivot"] },
			body: "## Review\n\n- `pick` `b.ts:9`: b\n\n## Decisions\n\n- Orchestrator: b.ts:9 stays\n",
		},
		"ask_human: decisions_pending",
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
		"a plan PR's own choice the maintainer settled",
		{ branch: "quest-plan/x", body: "## Decisions\n\n- Maintainer: a\n" },
		"merge_candidate: gates_passed [plan_choices]",
	],
	[
		"a plan PR's unpicked orchestrator choice",
		{ branch: "quest-plan/x", body: "## Decisions\n\n- Orchestrator: a\n" },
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
		"dispatch_review: decisions_pending",
	],
	[
		"an add-only plan with a choice nobody picked",
		{ branch: "quest-plan/x", routine: "plan", body: "## Decisions\n\n- Agent: a\n" },
		"ask_human: unsettled_choices",
	],
	[
		"an add-only plan flagged by a reviewer",
		{ branch: "quest-plan/x", routine: "plan", decisions: "pending" },
		"dispatch_review: decisions_pending",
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
		"an unpicked PR changed since its review and a manual dequeue",
		{
			awaitingPick: true,
			reviewRecord: { state: "stale", head: OLD, askFirst: [] },
			...stopped("manual", OLD),
		},
		"dispatch_review: stale_review",
	],
	[
		"an unpicked PR changed since its review",
		{ awaitingPick: true, reviewRecord: { state: "stale", head: OLD, askFirst: [] } },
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
	["a PR renaming out of AGENTS.md", { files: ["docs/old.md"], unswept: ["AGENTS.md"] }, "ask_human: agent_rules"],
	[
		"a PR deleting only the quest it claims",
		{ files: ["quest/m0/a.md"], sweep: { changes: { "quest/m0/a.md": "removed" } } },
		"ask_human: quest_drop",
	],
	[
		"a PR renaming a quest out of the tree",
		{
			files: ["docs/old.md"],
			unswept: ["quest/m1/old.md"],
			changes: [{ path: "docs/old.md", previous: "quest/m1/old.md", change: "renamed" }],
		},
		"ask_human: quest_drop",
	],
	[
		"a PR whose renamed files could not all be listed",
		{ files: ["docs/old.md"], unswept: null },
		"ask_human: agent_rules protected_path",
	],
	// Workflows, actions, and code owners
	["a PR editing a workflow", { files: [".github/workflows/ci.yml"] }, "ask_human: protected_path"],
	["a PR editing an action", { files: [".github/actions/a/action.yml"] }, "ask_human: protected_path"],
	["a PR editing CODEOWNERS", { files: ["CODEOWNERS"] }, "ask_human: protected_path"],
	[
		"a PR renaming out of CODEOWNERS",
		{ files: ["owners.txt"], unswept: [".github/CODEOWNERS"] },
		"ask_human: protected_path",
	],
	[
		"a PR editing a workflow on an orchestrator's base",
		{
			files: [".github/workflows/ci.yml"],
			policy: { orchestratorDecisions: true },
		},
		"ask_human: protected_path",
	],
	["a PR with more files than GitHub lists", { policy: { protectedPath: "too many" } }, "ask_human: protected_path"],
	["a PR editing quest.toml's tests", { files: ["quest.toml"] }, "merge_candidate: gates_passed"],
	[
		"a PR dropping quest.toml's review guard on an orchestrator's base",
		{ files: ["quest.toml"], policy: { repoDecisions: "it changes [repo] review", orchestratorDecisions: true } },
		"ask_human: repo_decisions",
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

test("a protected path names its file, and --afk and --back leave it for the user", () => {
	const [item] = plan(facts({ afk: true, pulls: [pull({ files: [".github/workflows/ci.yml"] })] }));
	expect(item).toMatchObject({
		action: "ask_human",
		afk: "hold",
		reasons: [{ code: "protected_path", detail: expect.stringContaining(".github/workflows/ci.yml") }],
	});
	expect(back([item!], new Set(), [])).toMatchObject({ heldReady: [item], blockers: [] });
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
	expect(
		runs(queue, ["on: merge_group\njobs:\n  a:\n    name: Queue build\n    uses: ./.github/workflows/build.yml\n"]),
	).toBe("queue");
	expect(runs("a (linux)", ["on: [merge_group, pull_request]\njobs:\n  a:\n    strategy: {}\n"])).toBe("pull");
	// Another app's check, an unreadable workflow, or a computed job name on PRs leaves it open.
	expect(runs("Queue build / Build (from app 7)", [QUEUE_WORKFLOW])).toBe("unknown");
	expect(runs(queue, [QUEUE_WORKFLOW, "on: ["])).toBe("unknown");
	const computed = `on: pull_request\njobs:\n  a:\n    name: \${{ matrix.os }}\n`;
	expect(runs(queue, [QUEUE_WORKFLOW, computed])).toBe("unknown");
	// A push runs on the branches it names, and on every branch when it names none but not when it names only tags.
	const on = (event: string, filter: string) => [
		`on:\n  ${event}:${filter}\njobs:\n  a:\n    name: Queue build\n    uses: ./.github/workflows/build.yml\n`,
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
		record: ["current", "diff-identical", "stale", "unknown", null],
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
			reviewRecord: at.record === null ? null : { state: at.record, head: OLD, askFirst: [] },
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
		const reviewed = at.record === "current" || at.record === "diff-identical";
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

test.each([
	["pull_request", "", true, "pull"],
	["pull_request_target", "", true, "pull"],
	["pull_request_review", "", false, "unknown"],
	["pull_request_review_comment", "", false, "unknown"],
	["pull_request", "branches: ['**', '!main']", false, "unknown"],
	["pull_request", "branches: ['**', '!main', main]", false, "pull"],
	["pull_request", "branches-ignore: [main]", false, "unknown"],
	["push", "", true, "unknown"],
	["push", "branches: ['feat/**']", true, "unknown"],
	["push", "branches: ['feat/**']", false, "pull"],
	["push", "branches: [main, 'quest-queue/**']", false, "queue"],
	["push", "branches: [main, 'quest-queue/**', '!quest-queue/main/**']", false, "unknown"],
	["push", "branches: ['feat/**', 'quest-queue/**']", true, "queue"],
	["push", "branches: ['feat/**', 'quest-queue/**']", false, "pull"],
] as const)("workflow %s %s (fork %s) reports on %s", (event, filter, fork, expected) => {
	const workflow = `on:\n  ${event}:\n    ${filter}\njobs:\n  lint:\n    runs-on: linux`;
	expect(reporter("lint", [workflow], { base: "main", branch: "feat/x", fork })).toBe(expected);
});

test("a push to a fork cannot report a base workflow's missing check", () => {
	const workflows = ["on: push\njobs:\n  lint:\n    runs-on: linux"];
	const checks = { expected: [check("lint", true, "expected")] };
	expect(decide({ workflows, checks, from: "fork/r" })).toBe("merge_candidate: gates_passed [queue_only_checks]");
	expect(decide({ workflows, checks, from: "O/R" })).toBe("wait: checks_unreported");
});
