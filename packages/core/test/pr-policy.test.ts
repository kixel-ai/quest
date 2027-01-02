// The one landing policy: what each mode refuses, in which order, and that no two modes disagree on a shared gate.
import { expect, test } from "bun:test";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-protocol/constants";

import { handBackWaits } from "../src/pr-body";
import { settlesReview } from "../src/pr-body-policy";
import {
	destructiveMigrationReason,
	type EnqueueFacts,
	evaluatePr,
	idleReason,
	type LandFacts,
	pickNeeded,
	QUEUE_CHECK,
	questDropReason,
	REVIEW_CONTEXT,
	type TriageFacts,
	titlePolicy,
	titleRefused,
} from "../src/pr-policy";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const AT = "2026-12-20T00:00:00Z";
const check = (name: string, required = true) => ({ name, required, result: "failure", url: null });
const signal = { kind: "decision" as const, url: "https://github.com/o/r/pull/1#c", author: "w", text: "no" };
const LISTED = "## Review\n\n- `pick` `a.ts:1`: a\n";
const SETTLED = `${LISTED}\n## Decisions\n\n- Maintainer: a.ts:1 stays\n`;

/** A writer's reviewed quest PR nothing blocks, in any mode. */
const clean = {
	state: "open",
	draft: false,
	head: HEAD,
	picked: HEAD,
	branch: "quest/m0/a",
	title: "fix: work",
	author: { login: "writer", access: "write" },
	mergeable: "mergeable",
	reviewDecision: null,
	autoMerge: null,
	mergeQueue: null,
	holds: [],
	starterHold: null,
	abandoned: false,
	locked: false,
	awaitingPick: false,
	body: "",
	waits: [],
	afkUnsure: 0,
	checks: { state: "success", passed: 2, failing: [], pending: [], expected: [] },
	threads: [],
	resolvesThreads: false,
	signals: [],
	reviewRecord: { state: "current", head: HEAD, askFirst: [] },
	securityPass: null,
	securityPassExempt: false,
	decisions: "clear",
	landingStopped: null,
	optOut: null,
	routine: null,
	tracked: true,
} satisfies Partial<TriageFacts> & Partial<EnqueueFacts>;
type Changes = Partial<
	Omit<TriageFacts, "files"> &
		Pick<
			LandFacts,
			| "unreviewed"
			| "uncleared"
			| "trusted"
			| "state"
			| "exempt"
			| "title"
			| "titlePolicy"
			| "landPick"
			| "destructiveMigration"
			| "protectedPath"
			| "repoDecisions"
			| "manualPick"
			| "picked"
		>
>;

const triage = (given: Changes = {}, files = ["src/a.ts"]) =>
	evaluatePr(
		{ ...clean, stall: null, viewer: { login: "writer", push: true }, ...given, files, parking: null },
		"triage",
	);
const enqueue = (given: Changes = {}, files = ["src/a.ts"], title = "feat: x") =>
	evaluatePr(
		{
			...clean,
			...given,
			title,
			files: files.map((path) => ({ path, previous: null, change: "modified" as const, added: "" })),
			inBase: true,
			gated: given.gated ?? true,
			queued: given.queued ?? false,
			ambiguousMethod: false,
		},
		"cli_auto_enqueue",
	);
const land = (mode: "manual_land" | "auto_land" | "queue_tick", given: Changes = {}) => {
	// `land` reads `reviewOnHead` directly from the head's contexts; in `clean`, `reviewRecord` is `current`.
	const facts = { ...clean, unreviewed: null, uncleared: null, trusted: true, reviewOnHead: true, ...given };
	return mode === "queue_tick"
		? evaluatePr(
				{
					agentRules: null,
					protectedPath: null,
					questDrop: null,
					repoDecisions: null,
					destructiveMigration: null,
					exempt: false,
					manualPick: false,
					landPick: false,
					askFirst: [],
					orchestratorDecisions: false,
					...facts,
				},
				mode,
			)
		: evaluatePr(facts, mode);
};
const codes = ({ blockers }: { blockers: { code: string }[] }) => blockers.map(({ code }) => code);

test("a clean PR passes every mode", () => {
	expect(triage()).toMatchObject({ action: "merge_candidate", blockers: [], idleReason: "actionable" });
	expect(enqueue()).toMatchObject({ action: "land", blockers: [] });
	for (const mode of ["manual_land", "auto_land", "queue_tick"] as const)
		expect(land(mode)).toEqual({ action: "land", blockers: [], judge: [], idleReason: "actionable" });
});

test("optional check waits and unreported PR workflows in triage never hide reviews, releases, or human picks", () => {
	const unreported: Changes = {
		gated: false,
		queued: false,
		unreportedWorkflows: [".github/workflows/ci.yml"],
		checks: { ...clean.checks, passed: 2 },
	};
	const optionalPending: Changes = {
		queued: false,
		checks: { ...clean.checks, pending: [check("optional", false)] },
	};
	for (const waitState of [unreported, optionalPending]) {
		expect(triage({ ...waitState, branch: "release-plz/main" })).toMatchObject({
			action: "ask_human",
			blockers: [{ code: "release" }],
		});
		expect(triage({ ...waitState, reviewRecord: null })).toMatchObject({
			action: "dispatch_review",
			blockers: [{ code: "missing_review" }],
		});
		expect(triage({ ...waitState, optOut: "auto_merge = false" })).toMatchObject({
			action: "ask_human",
			blockers: [{ code: "auto_merge_off" }],
		});
		expect(triage(waitState).action).toBe("wait");
	}
	// Unrelated passing checks do not clear `unreportedWorkflows`.
	expect(triage(unreported)).toMatchObject({
		action: "wait",
		blockers: [{ code: "checks_unreported", detail: expect.stringContaining(".github/workflows/ci.yml") }],
	});
	expect(land("auto_land", unreported)).toMatchObject({
		action: "refuse",
		blockers: [{ code: "checks_unreported", detail: expect.stringContaining(".github/workflows/ci.yml") }],
	});
});

test.each(["current", "diff-identical"] as const)("a %s local review answers Ask first", (state) => {
	const record = { ...clean.reviewRecord, state, head: state === "current" ? HEAD : OLD };
	expect(triage({ reviewRecord: record })).toMatchObject({ action: "merge_candidate", judge: [] });
	const reviewRecord: TriageFacts["reviewRecord"] = { ...record, askFirst: ["pivot", "trust_boundary"] };
	expect(triage({ reviewRecord })).toMatchObject({
		action: "ask_human",
		decidable: false,
		judge: [],
		blockers: [{ code: "ask_first", detail: expect.stringContaining("pivot, trust_boundary") }],
	});
	expect(triage({ reviewRecord, orchestratorDecisions: true }).blockers).toEqual([
		{ code: "ask_first", detail: "its review tripped Ask first gates: trust_boundary" },
	]);
});

test.each([false, true])(
	"unattested reviews need a fresh round even with orchestrator decisions = %s",
	(orchestratorDecisions) => {
		for (const given of [
			{ reviewRecord: { ...clean.reviewRecord, askFirst: null } },
			{ reviewRecord: { ...clean.reviewRecord, state: "diff-identical", head: OLD, askFirst: null } },
		] satisfies Changes[]) {
			expect(triage({ ...given, orchestratorDecisions })).toMatchObject({
				action: "dispatch_review",
				blockers: [{ code: "ask_first" }],
				judge: [],
			});
			for (const exception of [{ routine: "park" as const }, { exempt: true }, { landPick: true }])
				expect(triage({ ...given, ...exception, orchestratorDecisions })).toMatchObject({
					action: "merge_candidate",
					judge: [],
				});
		}
	},
);

test("a body-bound bot review cannot supply an attestation on another round", () => {
	const bot = {
		author: { login: "helper", access: "read" as const },
		securityPassExempt: true,
		reviewRecord: { ...clean.reviewRecord, askFirst: null },
	};
	expect(triage(bot)).toMatchObject({ action: "ask_human", blockers: [{ code: "ask_first" }] });
	expect(triage({ ...bot, exempt: true }).action).toBe("merge_candidate");
	expect(triage({ ...bot, landPick: true }).action).toBe("merge_candidate");
});

test("triage and automatic landing agree on breaking titles, review gates and recorded picks", () => {
	for (const title of ["feat!: x", "feat(api)!: x", "feat!(api): x", "fix: x!"])
		for (const orchestratorDecisions of [false, true])
			for (const landPick of [false, true])
				for (const askFirst of [[], ["trust_boundary"], ["pivot"], null] satisfies LandFacts["askFirst"][])
					for (const body of ["", LISTED, SETTLED]) {
						const facts = { title, orchestratorDecisions, landPick, body };
						const automatic = land("auto_land", { ...facts, askFirst });
						const next = triage({ ...facts, reviewRecord: { ...clean.reviewRecord, askFirst } });
						expect(next.action === "merge_candidate").toBe(automatic.action === "land");
						if (automatic.action === "land") expect(next.judge).toEqual([]);
					}
	const title = "feat(api)!: x";
	expect(triage({ title })).toMatchObject({ action: "ask_human", blockers: [{ code: "breaking" }] });
	expect(triage({ title, orchestratorDecisions: true }).action).toBe("merge_candidate");
	expect(codes(triage({ title, landPick: true, awaitingPick: true }))).toEqual(["awaiting_pick"]);
	expect(codes(triage({ title, landPick: true, reviewRecord: null }))).toEqual(["missing_review"]);
});

test("a base that requires conventional titles refuses any other in every landing mode, a pick included", () => {
	const given = { title: "Add a thing", titlePolicy: "release-plz.toml" };
	const verdicts = [
		triage(given),
		enqueue(given, undefined, given.title),
		land("manual_land", { ...given, landPick: true }),
		land("auto_land", given),
	];
	for (const verdict of verdicts) {
		expect(codes(verdict)).toEqual(["conventional_title"]);
		expect(verdict.blockers[0]!.detail).toContain("release-plz.toml");
		expect(verdict.blockers[0]!.detail).toContain('quest pr edit <pr> --title "<type>(<scope>): <summary>"');
	}
	expect(verdicts[0]!.action).toBe("dispatch_iterate");
	const body = "## Caused by\n\n- [o/r#3](https://github.com/o/r/pull/3) - broke it\n";
	expect(codes(triage({ ...given, body }))).toEqual(["caused_by", "conventional_title"]);
	expect(codes(triage({ ...given, reviewRecord: null }))).toEqual(["missing_review"]);
	// The queue judges a pick that already passed, and a base without the policy takes any title.
	expect(land("queue_tick", given).action).toBe("land");
	for (const fine of [
		{ ...given, titlePolicy: null },
		{ ...given, title: "feat(a): thing" },
	]) {
		expect(triage(fine).action).toBe("merge_candidate");
		expect(enqueue(fine, undefined, fine.title).action).toBe("land");
		expect(land("manual_land", fine).action).toBe("land");
	}
});

test.each<[string, boolean]>([
	...["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"].map(
		(type): [string, boolean] => [`${type}: x`, true],
	),
	["feat!: x", true],
	["feat(api)!: x", true],
	["fix(@scope/pkg.name_1-a): x", true],
	["chore(land): file the red suite unit", true],
	[`chore(land): file the kuic regression landing ${"b".repeat(12)}`, true],
	[`revert: ${"b".repeat(12)} for unit:packages/core`, true],
	["docs(quest): park m0/a", true],
	["chore(quest): retire quest/m0/a.md", true],
	["Add a thing", false],
	["quest land: file the red suite unit", false],
	["Feat: x", false],
	["feature: x", false],
	["feat x", false],
	["feat:x", false],
	["feat: ", false],
	["feat:  x", false],
	["feat(): x", false],
	["feat(API): x", false],
	["feat!(api): x", false],
	[" feat: x", false],
	["[S] feat: x", false],
])("the title %j is conventional: %p", (title, conventional) => {
	expect(titleRefused({ title, titlePolicy: "quest.toml" }) === null).toBe(conventional);
	expect(titleRefused({ title, titlePolicy: null })).toBeNull();
});

test("syncs, releases, and bots keep their titles, but only from the base repository itself", () => {
	const source = "release-plz.toml";
	const exempt = ["quest-sync/main-to-stable", "quest-sync/stable-to-main", "release-plz-2026", "release-plz/main"];
	for (const branch of exempt) {
		expect(titlePolicy(source, { branch, inBase: true, bot: false })).toBeNull();
		expect(titlePolicy(source, { branch, inBase: false, bot: false })).toBe(source);
	}
	expect(titlePolicy(source, { branch: "dependabot/npm/x", inBase: true, bot: true })).toBeNull();
	expect(titlePolicy(source, { branch: "dependabot/npm/x", inBase: false, bot: true })).toBe(source);
	for (const branch of ["quest/m0/a", "my-release-plz-1", "release-plzz"])
		expect(titlePolicy(source, { branch, inBase: true, bot: false })).toBe(source);
	expect(titlePolicy(null, { branch: "quest/m0/a", inBase: true, bot: false })).toBeNull();
});

test("only a new pick clears a manual dequeue, even after repairs and a fresh review", () => {
	for (const reason of ["manual", "manually_disabled"]) {
		for (const head of [null, HEAD, OLD])
			for (const rerun of [true, false]) {
				const landingStopped = { reason, actor: "writer", at: AT, head, rerun };
				expect(triage({ landingStopped })).toMatchObject({
					action: "ask_human",
					decidable: false,
					blockers: [{ code: "manual_dequeue" }],
					judge: [],
				});
				expect(codes(enqueue({ landingStopped }))).toContain("manual_dequeue");
			}
	}
});

test("a disabled pick leaves repairs, review and open waits visible before the maintainer picks again", () => {
	const landingStopped = { reason: "manually_disabled", actor: "writer", at: AT, head: OLD, rerun: true };
	const waits = handBackWaits("## Waiting\n\n- Maintainer: pick one?\n  - A (Recommended) - fast\n  - B - slow\n");
	expect(triage({ landingStopped, waits })).toMatchObject({
		action: "ask_human",
		decidable: true,
		blockers: [{ code: "maintainer_wait" }],
		waits,
	});
	expect(triage({ landingStopped, waits, orchestratorDecisions: true })).toMatchObject({ action: "decide", waits });
	expect(triage({ landingStopped, locked: true })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "review_lock" }],
	});
	expect(triage({ landingStopped, mergeable: "conflicting" })).toMatchObject({
		action: "dispatch_iterate",
		blockers: [{ code: "conflict" }],
	});
	expect(triage({ landingStopped, reviewRecord: null })).toMatchObject({
		action: "dispatch_review",
		blockers: [{ code: "missing_review" }],
	});
	expect(
		triage({ landingStopped, reviewRecord: { ...clean.reviewRecord, askFirst: ["trust_boundary"] } }),
	).toMatchObject({
		action: "ask_human",
		decidable: false,
		blockers: [{ code: "manual_dequeue" }, { code: "ask_first" }],
	});
});

test("live gates can verify a repair on an unchanged head without a check rerun", () => {
	for (const reason of [
		"head_moved",
		"unanswered_signal",
		"unresolved_conversations",
		"changes_requested",
		"merge_conflict",
		"caused_by",
		"afk_unsure",
		"maintainer_wait",
		"decisions_pending",
		"ask_first",
		"breaking",
	]) {
		const landingStopped = { reason, actor: "queue", at: AT, head: HEAD, rerun: false };
		expect(triage({ landingStopped })).toMatchObject({ action: "merge_candidate", judge: [] });
		expect(enqueue({ landingStopped })).toMatchObject({ action: "land", blockers: [] });
	}
	const landingStopped = { reason: "unanswered_signal", actor: "queue", at: AT, head: HEAD, rerun: false };
	expect(triage({ landingStopped, signals: [signal] })).toMatchObject({
		action: "dispatch_iterate",
		blockers: [{ code: "signal" }],
	});
	expect(triage({ landingStopped: { ...landingStopped, reason: "head_moved" }, reviewRecord: null })).toMatchObject({
		action: "dispatch_review",
		blockers: [{ code: "missing_review" }],
	});
});

test("a refused restore stays a person's until the branch leaves the unlanded commit", () => {
	const at = (head: string | null, rerun: boolean) => ({
		landingStopped: { reason: "restore_refused", actor: "queue", at: AT, head, rerun },
	});
	// Whatever the unlanded commit shows, no repair or review belongs on it.
	const shown: Changes[] = [
		{},
		{ reviewRecord: null },
		{ reviewRecord: { ...clean.reviewRecord, state: "stale", head: OLD } },
		{ checks: { ...clean.checks, failing: [check("CI")] } },
		{ mergeable: "conflicting" },
		{ signals: [signal] },
		{ locked: true },
		{ holds: [{ label: "quest:active" }], abandoned: true },
		{ body: "## Waiting\n\n- [x] Maintainer: which?\n" },
		{ orchestratorDecisions: true },
		{ author: { login: "guest", access: "read" } },
	];
	for (const rerun of [true, false]) {
		for (const head of [HEAD, null])
			for (const given of shown) {
				expect(triage({ ...given, ...at(head, rerun) })).toMatchObject({
					action: "ask_human",
					decidable: false,
					judge: [],
					blockers: [{ code: "landing_stopped", detail: `restore_refused by queue at ${AT}` }],
				});
				expect(codes(enqueue({ ...given, ...at(head, rerun) }))).toContain("landing_stopped");
			}
		// Restored to the tested head, or pushed past it: the live gates decide again.
		expect(triage(at(OLD, rerun))).toMatchObject({ action: "merge_candidate", blockers: [] });
		expect(triage({ ...at(OLD, rerun), reviewRecord: null })).toMatchObject({ action: "dispatch_review" });
		expect(enqueue(at(OLD, rerun))).toMatchObject({ action: "land", blockers: [] });
	}
	expect(triage({ ...at(HEAD, false), picked: OLD })).toMatchObject({
		action: "wait",
		blockers: [{ code: "head_moved" }],
	});
	expect(triage({ ...at(HEAD, false), holds: [{ label: "quest:active" }] })).toMatchObject({
		action: "wait",
		blockers: [{ code: "held" }],
	});
});

test.each(["No concerns.", "<!-- no flagged decisions -->", "- passed"])(
	"asks none still reports %s consistently",
	(line) => {
		const given = { body: `## Review\n\n${line}\n` };
		for (const verdict of [triage(given), enqueue(given), ...UNPICKED.map((mode) => land(mode, given))]) {
			expect(codes(verdict)).toEqual(["decisions_pending"]);
			const detail = verdict.blockers[0]!.detail;
			expect(detail).toContain(line);
			expect(detail).toContain("## Validation");
			expect(detail).toContain('quest pr edit --section Review --body ""');
			expect(detail?.includes("QUEST_USER_ASKED=1")).toBe(line.startsWith("-"));
		}
	},
);

test("a mechanical fix record in Review lists no flagged decision", () => {
	const body = `## Review\n\nmechanical fix by quest-land: \`merge main\` (head ${HEAD})\n`;
	expect(triage({ body }).action).toBe("merge_candidate");
	expect(enqueue({ body })).toMatchObject({ action: "land", blockers: [] });
	for (const mode of ["manual_land", "auto_land", "queue_tick"] as const)
		expect(land(mode, { body })).toMatchObject({ action: "land", blockers: [] });
	expect(triage({ body, decisions: "pending" }).action).toBe("dispatch_review");
	expect(triage({ body: `${body}\n- pick justfile:5 choose\n` }).action).toBe("ask_human");
});

test.each([
	["failed_checks", "dispatch_iterate"],
	["unreviewed", "dispatch_review"],
	["security_pass", "dispatch_review"],
	["tree_mismatch", "ask_human"],
])("a %s drop requires a known change of head or a fresh success", (reason, action) => {
	for (const head of [HEAD, null, OLD])
		for (const rerun of [true, false]) {
			const landingStopped = { reason, actor: "queue", at: AT, head, rerun };
			const fixed = head === OLD || rerun;
			expect(triage({ landingStopped })).toMatchObject({
				action: fixed ? "merge_candidate" : action,
				judge: [],
				blockers: fixed ? [] : [{ code: "landing_stopped" }],
			});
			if (action === "dispatch_review") {
				const contributor = { author: { login: "guest", access: "read" }, securityPass: "clear" } as const;
				expect(triage({ ...contributor, landingStopped })).toMatchObject({
					action: fixed ? "ask_human" : "dispatch_review",
					blockers: [{ code: fixed ? "contributor_pick" : "landing_stopped" }],
				});
			}
		}
});

test("a checked-off draft goes back to its writer before its first review", () => {
	const body = "## Waiting\n\n- [x] Maintainer: which?\n";
	expect(triage({ draft: true, body, reviewRecord: null })).toMatchObject({
		action: "dispatch_iterate",
		blockers: [{ code: "cleared_wait" }],
	});
	expect(triage({ draft: true, body })).toMatchObject({ action: "dispatch_review" });
});

// What triage says of each gate, and whether each landing mode stops on it: manual, auto, the queue, `quest pr ready`.
test.each<[string, Changes, string, [string | null, string | null, string | null, string | null]]>([
	["a hold", { holds: [{ label: "quest:active" }] }, "wait held", ["held", "held", "held", "held"]],
	["a starter's draft", { draft: true, starterHold: {} }, "wait held", ["held", "held", "held", "not_open"]],
	// Only triage knows the session ended, and dispatches someone to take the hold over; nothing lands past it.
	[
		"an abandoned hold",
		{ holds: [{ label: "quest:active" }], abandoned: true },
		"dispatch_iterate abandoned_hold",
		["held", "held", "held", "held"],
	],
	["a moved head", { picked: OLD }, "wait head_moved", ["head_moved", "head_moved", null, null]],
	[
		"a PR nobody picked",
		{ awaitingPick: true },
		"ask_human awaiting_pick",
		[null, "awaiting_pick", null, "awaiting_pick"],
	],
	[
		"a settled ## Waiting section",
		{ body: "## Waiting\n\n- [x] Maintainer: which?\n" },
		"dispatch_review cleared_wait",
		["maintainer_wait", "maintainer_wait", "maintainer_wait", "maintainer_wait"],
	],
	[
		"an AFK (unsure) decision",
		{ afkUnsure: 1 },
		"ask_human afk_unsure",
		["afk_unsure", "afk_unsure", "afk_unsure", "afk_unsure"],
	],
	[
		"an unfinished Caused by line",
		{ body: "## Caused by\n\n- [o/r#3](https://github.com/o/r/pull/3) - broke it\n" },
		"dispatch_iterate caused_by",
		["caused_by", "caused_by", "caused_by", "caused_by"],
	],
	[
		"a failed optional check",
		{ checks: { ...clean.checks, failing: [check("CI", false)] } },
		"dispatch_iterate failed_checks",
		["failed_checks", "failed_checks", null, "failed_checks"],
	],
	[
		"a failed review",
		{ checks: { ...clean.checks, failing: [check(REVIEW_CONTEXT, false)] } },
		"dispatch_iterate open_findings",
		["failed_checks", "failed_checks", null, "failed_checks"],
	],
	[
		"the queue's own report",
		{ checks: { ...clean.checks, failing: [check(QUEUE_CHECK, false)] } },
		"merge_candidate",
		[null, null, null, null],
	],
	["a signal", { signals: [signal] }, "dispatch_iterate signal", ["signal", "signal", "signal", "signal"]],
	[
		"changes requested",
		{ reviewDecision: "changes_requested" },
		"ask_human changes_requested",
		// Only a person's explicit --pick arms auto-merge past CHANGES_REQUESTED.
		[null, "changes_requested", "changes_requested", "changes_requested"],
	],
	[
		"auto_merge = false opt-out",
		{ optOut: "the base's quest.toml sets [repo] auto_merge = false" },
		"ask_human auto_merge_off",
		[null, "auto_merge_off", null, "auto_merge_off"],
	],
	[
		"an optional check running without a queue",
		{ checks: { ...clean.checks, pending: [check("CI", false)] }, queued: false },
		"wait checks_pending",
		[null, "checks_pending", null, "checks_pending"],
	],
	[
		"an unreported PR workflow on an ungated base",
		{
			checks: { ...clean.checks, passed: 2 },
			gated: false,
			queued: false,
			unreportedWorkflows: [".github/workflows/ci.yml"],
		},
		"wait checks_unreported",
		[null, "checks_unreported", null, "checks_unreported"],
	],
	[
		"flagged decisions no Review section lists",
		{ decisions: "pending" },
		"dispatch_review decisions_pending",
		[null, "decisions_pending", "decisions_pending", "decisions_pending"],
	],
	[
		"flagged decisions nobody settled",
		{ decisions: "pending", body: LISTED },
		"ask_human decisions_pending",
		[null, "decisions_pending", "decisions_pending", "decisions_pending"],
	],
	[
		"flagged decisions only an agent settled",
		{ decisions: "pending", body: `${LISTED}\n## Decisions\n\n- Advisor: a\n- Agent: b\n` },
		"ask_human decisions_pending",
		[null, "decisions_pending", "decisions_pending", "decisions_pending"],
	],
	[
		"flagged decisions the maintainer settled",
		{ decisions: "pending", body: SETTLED },
		"merge_candidate",
		[null, null, null, null],
	],
	[
		"agent rules, skills, or context",
		{ agentRules: "it changes AGENTS.md, which steers agents" },
		"ask_human agent_rules",
		[null, "agent_rules", "agent_rules", null],
	],
])("%s", (_, given, triaged, [manual, auto, queue, ready]) => {
	const verdict = triage(given);
	expect([verdict.action, ...codes(verdict)].join(" ")).toBe(triaged);
	expect(codes(land("manual_land", given))[0] ?? null).toBe(manual);
	expect(codes(land("auto_land", given))[0] ?? null).toBe(auto);
	expect(codes(land("queue_tick", given))[0] ?? null).toBe(queue);
	expect(codes(enqueue(given))[0] ?? null).toBe(ready);
});

test("a stalled review asks ahead of an ended hold and its waits, and only while it still fails", () => {
	const body = "## Waiting\n\n- Maintainer: which?\n";
	const given: Changes = {
		holds: [{ label: "quest:active" }],
		abandoned: true,
		waits: handBackWaits(body),
		body,
		stall: "3 rounds",
	};
	const checks = { ...clean.checks, failing: [check(REVIEW_CONTEXT, false)] };
	const stalled = triage({ ...given, checks });
	expect(stalled).toMatchObject({ action: "ask_human", decidable: false, waits: given.waits });
	expect(codes(stalled)).toEqual(["review_stall", "open_findings"]);
	expect(codes(triage({ ...given, checks, locked: true }))[0]).toBe("review_lock");
	expect(codes(triage(given))).toEqual(["abandoned_hold"]);
});

test("an author who cannot push settles no flagged decision of their own PR", () => {
	const given: Changes = { decisions: "pending", body: SETTLED };
	expect(codes(land("auto_land", { ...given, trusted: false }))).toEqual(["decisions_pending"]);
	expect(codes(land("manual_land", { ...given, trusted: false }))).toEqual([]);
});

test("a parked quest lands past the flagged decisions no review judges it by, in every mode", () => {
	const parks: Changes = { decisions: "pending", routine: "park", branch: "quest-park/m0/a", exempt: true };
	expect(triage(parks).action).toBe("merge_candidate");
	expect(enqueue(parks).action).toBe("land");
	for (const mode of ["manual_land", "auto_land", "queue_tick"] as const)
		expect(land(mode, parks)).toMatchObject({ action: "land", blockers: [] });
	expect(codes(land("auto_land", { ...parks, exempt: false }))).toEqual(["decisions_pending"]);
});

test("a workflow, an action, or the code owners land only by a person's pick of the exact head, in every mode", () => {
	const given = [
		{},
		{ orchestratorDecisions: true },
		// No landing comment, exemption, or stop the queue left clears or hides it.
		{ landPick: true },
		{ exempt: true },
		{ landingStopped: { reason: "protected_path", actor: "quest", at: AT, head: HEAD } as never },
	] satisfies Changes[];
	for (const path of [".github/workflows/ci.yml", ".github/actions/a/action.yml", "CODEOWNERS", "docs/CODEOWNERS"])
		for (const changes of given) {
			const why = expect.stringContaining(path);
			expect(triage(changes, [path])).toMatchObject({
				action: "ask_human",
				decidable: false,
				blockers: [{ code: "protected_path", detail: why }],
			});
			expect(enqueue(changes, [path]).blockers).toEqual([{ code: "protected_path", detail: why }]);
			const facts: Changes = { ...changes, protectedPath: `it changes ${path}` };
			expect(land("manual_land", facts).action).toBe("land");
			for (const mode of ["auto_land", "queue_tick"] as const) {
				expect(land(mode, facts).blockers).toEqual([{ code: "protected_path", detail: why }]);
				expect(land(mode, { ...facts, picked: HEAD, manualPick: true }).action).toBe("land");
				expect(codes(land(mode, { ...facts, picked: OLD, manualPick: true }))).toContain("protected_path");
			}
		}
	// A list nobody could read in full names no path, so its caller's reason stands.
	expect(codes(triage({ protectedPath: "it changes more files than GitHub lists" }))).toEqual(["protected_path"]);
});

test("routine quest.toml edits land, and no orchestrator decision clears one to who decides or how reviews are seated", () => {
	for (const path of ["quest.toml", "app/quest.toml"]) {
		expect(triage({}, [path]).action).toBe("merge_candidate");
		expect(enqueue({}, [path]).action).toBe("land");
	}
	const body = `${LISTED}\n## Decisions\n\n- Orchestrator: \`quest.toml:2\` the guard goes\n- Maintainer: a\n`;
	for (const repoDecisions of ["it changes [repo] decisions", "it changes [repo] review"])
		for (const given of [
			{},
			{ body: body.replace(LISTED, "") },
			{ exempt: true },
			{ landPick: true },
		] satisfies Changes[]) {
			const facts: Changes = { ...given, orchestratorDecisions: true, repoDecisions };
			expect(triage(facts, ["quest.toml"])).toMatchObject({
				action: "ask_human",
				decidable: false,
				blockers: [{ code: "repo_decisions", detail: repoDecisions }],
			});
			expect(codes(enqueue(facts, ["quest.toml"]))).toEqual(["repo_decisions"]);
			for (const mode of ["auto_land", "queue_tick"] as const) {
				expect(codes(land(mode, facts))).toEqual(["repo_decisions"]);
				expect(land(mode, { ...facts, picked: HEAD, manualPick: true }).action).toBe("land");
			}
		}
});

test("only a review of its own diff guards a path that was edited since", () => {
	const workflow = [".github/workflows/ci.yml"];
	const stale: Changes = { reviewRecord: { ...clean.reviewRecord, state: "stale", head: OLD } };
	expect(codes(triage(stale, workflow))).toEqual(["stale_review"]);
	expect(codes(triage(stale))).toEqual(["stale_review"]);
	expect(codes(triage({ ...stale, landPick: true }))).toEqual(["stale_review"]);
	for (const mode of ["manual_land", "auto_land", "queue_tick"] as const) {
		expect(codes(land(mode, { unreviewed: "needs a review" }))).toEqual(["unreviewed"]);
		expect(codes(land(mode, { uncleared: "has no pass" }))).toEqual(["security_pass"]);
	}
	expect(codes(enqueue({}, ["src/a.ts"], "feat(api)!: x"))).toEqual(["breaking"]);
});

test("agent rules, skills, and context require a human pick in triage, ready, and automatic landing, but manual land allows them", () => {
	for (const path of [
		"AGENTS.md",
		"packages/cli/assets/CONTEXT.md",
		"packages/cli/assets/context/rust.md",
		"packages/cli/assets/skills/plan.md",
		".claude/skills/a/SKILL.md",
		".codex/rules/a.md",
		"docs/REVIEW.md",
	]) {
		const triaged = triage({}, [path]);
		expect(triaged).toMatchObject({ action: "ask_human", decidable: false });
		expect(codes(triaged)).toEqual(["agent_rules"]);
		expect(triaged.judge).toEqual([]);
		expect(codes(enqueue({}, [path]))).toEqual(["agent_rules"]);
	}
	// Untracked docs under docs/ skip untracked_feature, while docs/REVIEW.md still carries it.
	expect(triage({ tracked: false }, ["docs/guide.md"]).judge).not.toContain("untracked_feature");
	expect(triage({ tracked: false }, ["docs/REVIEW.md"]).judge).toContain("untracked_feature");
	// Combined with awaiting_pick, both blockers report in order.
	expect(codes(triage({ awaitingPick: true }, ["AGENTS.md"]))).toEqual(["awaiting_pick", "agent_rules"]);
	// CONTRIBUTING.md is not an agent-rule auto-land block.
	expect(triage({}, ["CONTRIBUTING.md"]).action).toBe("merge_candidate");
	expect(enqueue({}, ["CONTRIBUTING.md"]).action).toBe("land");
});

test("destructive migrations require a human pick in every automatic mode", () => {
	const files = [
		{ path: "db/migrations/2.sql", previous: null, change: "modified" as const, added: "DROP TABLE old;" },
	];
	const reason = destructiveMigrationReason(files);
	expect(reason).toContain("drops or truncates");
	expect(destructiveMigrationReason([{ ...files[0]!, added: "ALTER TABLE old ADD COLUMN fresh int;" }])).toBeNull();
	expect(destructiveMigrationReason([{ ...files[0]!, added: null }])).toContain("no diff");
	expect(destructiveMigrationReason(null)).toContain("cannot be verified");
	for (const mode of ["auto_land", "queue_tick"] as const)
		expect(codes(land(mode, { destructiveMigration: reason }))).toEqual(["destructive_migration"]);
	expect(codes(land("manual_land", { destructiveMigration: reason }))).toEqual([]);
	expect(
		codes(land("auto_land", { destructiveMigration: reason, manualPick: true, head: HEAD, picked: HEAD })),
	).toEqual([]);
	expect(triage({ destructiveMigration: reason })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "destructive_migration" }],
	});
	expect(
		codes(
			evaluatePr(
				{ ...clean, title: "feat: migration", files, inBase: true, gated: true, queued: false, ambiguousMethod: false },
				"cli_auto_enqueue",
			),
		),
	).toEqual(["destructive_migration"]);
});

/** Every combination of `axes`' values, merged. */
const product = (axes: Changes[][]): Changes[] =>
	axes.reduce<Changes[]>((all, axis) => all.flatMap((given) => axis.map((next) => ({ ...given, ...next }))), [{}]);

const MIXES = product([
	[{}, { holds: [{ label: "quest:active" }] }, { holds: [{ label: "quest:active" }], abandoned: true }],
	[{}, { awaitingPick: true }],
	[{}, { afkUnsure: 1 }],
	[{}, { signals: [signal] }],
	[
		{},
		{ checks: { ...clean.checks, failing: [check("CI")] } },
		{ checks: { ...clean.checks, pending: [check("CI")] } },
	],
	[{}, { destructiveMigration: "db/migrations/2.sql drops or truncates stored data" }],
	[{ decisions: "clear" }, { decisions: "pending" }],
	[
		{},
		{ body: LISTED },
		{ body: SETTLED },
		{ body: "## Waiting\n\n- Maintainer: which?\n", waits: handBackWaits("## Waiting\n\n- Maintainer: which?\n") },
		{ body: "## Waiting\n\n- [x] Maintainer: which?\n" },
	],
	[{}, { locked: true }],
	[{}, { autoMerge: { enabledAt: AT, head: HEAD } }, { autoMerge: { enabledAt: AT, head: OLD } }, { mergeQueue: {} }],
]);

function checkNesting(cases: readonly Changes[], files: string[]): number {
	let landed = 0;
	for (const given of cases) {
		const [manual, auto, queue, ready] = [
			land("manual_land", given),
			land("auto_land", given),
			land("queue_tick", given),
			enqueue(given, files),
		].map(({ action }) => action === "land");
		const triaged = triage(given, files);
		const candidate = triaged.action === "merge_candidate";
		// Triage's candidates are what a coordinator picks with --auto, so its pick never refuses one.
		if (candidate) expect(auto).toBe(true);
		// `quest pr ready` also arms one whose required checks still run, and `land` reads the label itself.
		if (ready) expect([auto, candidate || codes(triaged)[0] === "checks_pending"]).toEqual([true, true]);
		if (auto) expect(manual).toBe(true);
		// The queue refuses only what a manual pick records itself for, which clears it there.
		const unsettled = (given.decisions === "pending" || given.body === LISTED) && given.body !== SETTLED;
		if (manual) expect(queue).toBe(!unsettled && !given.agentRules && !given.destructiveMigration);
		if (manual && !given.agentRules && !given.destructiveMigration)
			expect(land("queue_tick", { ...given, landPick: true }).action).toBe("land");
		// What automatic landing adds is exactly the label, the unsettled decisions, and agent rules.
		expect(auto).toBe(manual && !given.awaitingPick && !unsettled && !given.agentRules && !given.destructiveMigration);
		if (candidate) landed++;
	}
	return landed;
}

test("the modes nest: whatever a stricter one lands, every looser one does", () => {
	expect(checkNesting(MIXES, ["src/a.ts"])).toBeGreaterThan(0);
});

test("the modes nest when agent rules change: never auto-landed, manual land still follows shared gates", () => {
	const cases = product([
		[{}, { holds: [{ label: "quest:active" }] }, { holds: [{ label: "quest:active" }], abandoned: true }],
		[{}, { awaitingPick: true }],
		[{}, { afkUnsure: 1 }],
		[{}, { signals: [signal] }],
		[
			{},
			{ checks: { ...clean.checks, failing: [check("CI")] } },
			{ checks: { ...clean.checks, pending: [check("CI")] } },
		],
		[{ decisions: "clear" }, { decisions: "pending" }],
		[
			{},
			{ body: SETTLED },
			{ body: "## Waiting\n\n- Maintainer: which?\n", waits: handBackWaits("## Waiting\n\n- Maintainer: which?\n") },
		],
		[{}, { locked: true }],
		[{}, { autoMerge: { enabledAt: AT, head: HEAD } }, { mergeQueue: {} }],
	]).map((given) => ({ ...given, agentRules: "it changes AGENTS.md, which steers agents" }));
	expect(checkNesting(cases, ["AGENTS.md"])).toBe(0);
});

test("a PR's idle reason agrees with what triage does about it", () => {
	const held = ["held", "queued"];
	for (const given of MIXES) {
		const { action, idleReason: idle, blockers } = triage(given);
		expect(idle).toBe(idleReason({ ...clean, ...given }));
		// An ended hold names itself first, though triage waits while its PR is still queued.
		if (idle === "abandoned") continue;
		// Held or queued by one is a wait by the other, whichever each names first.
		expect(held.includes(idle)).toBe(action === "wait" && held.includes(blockers[0]!.code));
		if (action === "merge_candidate") expect(idle).toBe("actionable");
	}
});

test("blockers come in one order, most pressing first", () => {
	const all: Changes = {
		state: "closed",
		picked: OLD,
		awaitingPick: true,
		holds: [{ label: "quest:active" }],
		body: "## Caused by\n\n- [o/r#3](https://github.com/o/r/pull/3) - broke it\n\n## Waiting\n\n- x\n",
		afkUnsure: 1,
		checks: { ...clean.checks, failing: [check("CI")] },
		signals: [signal],
		unreviewed: "x",
		uncleared: "y",
		decisions: "pending",
		askFirst: null,
		title: "feat!: x",
		orchestratorDecisions: false,
		agentRules: "it changes AGENTS.md, which steers agents",
	};
	const auto = codes(land("auto_land", all));
	expect(auto).toEqual([
		"not_open",
		"head_moved",
		"awaiting_pick",
		"maintainer_wait",
		"held",
		"caused_by",
		"afk_unsure",
		"failed_checks",
		"signal",
		"unreviewed",
		"security_pass",
		"decisions_pending",
		"ask_first",
		"breaking",
		"agent_rules",
	]);
	const picks = ["decisions_pending", "ask_first", "breaking"];
	expect(codes(land("manual_land", all))).toEqual(
		auto.filter((code) => !["awaiting_pick", ...picks, "agent_rules"].includes(code)),
	);
	expect(pickNeeded({ ...clean, trusted: true, ...all }).map(({ code }) => code as string)).toEqual(picks);
});

test("triage requires a settling entry for each citation before an automatic pick", () => {
	const review = "## Review\n\n- `pick` `docs/a.md:3`: a\n- `pick` `b.ts:9`: b\n";
	const entries = [
		"",
		"- Agent: `docs/a.md:3` and `b.ts:9`\n",
		"- Maintainer: `docs/a.md:3` a\n",
		"- Maintainer: `b.ts:9` b\n",
	];
	const seen = new Set<string>();
	for (const listed of ["", LISTED, review])
		for (const first of entries)
			for (const second of entries) {
				const body = `${listed}\n## Decisions\n\n${first}${second}`;
				const lands = land("auto_land", { decisions: "pending", body }).action === "land";
				const { action, judge } = triage({ decisions: "pending", body });
				expect(action).toBe(!listed ? "dispatch_review" : settlesReview(body) ? "merge_candidate" : "ask_human");
				expect(lands).toBe(settlesReview(body));
				expect(judge).toEqual([]);
				seen.add(`${lands} ${settlesReview(body)}`);
			}
	expect([...seen].sort()).toEqual(["false false", "true true"]);
});

test('[repo] decisions = "orchestrator" routes decidable gates to decide while keeping security, physical, agent_rules, and releases human-only', () => {
	const orch = { orchestratorDecisions: true };
	const waitDecision = handBackWaits(
		"## Waiting\n\n- Maintainer: pick one?\n  - A (Recommended) - fast\n  - B - slow\n",
	);
	const waitAction = handBackWaits("## Waiting\n\n- Maintainer (action): configure DNS\n");
	const waitPc = handBackWaits("## Waiting\n\n- Maintainer (PC): sign notarization\n");

	// Decidable gates route to `decide`
	expect(triage({ ...orch, waits: waitDecision })).toMatchObject({
		action: "decide",
		blockers: [{ code: "maintainer_wait" }],
	});
	expect(triage({ ...orch, locked: true })).toMatchObject({ action: "decide", blockers: [{ code: "review_lock" }] });
	expect(
		triage({ ...orch, checks: { ...clean.checks, failing: [check(REVIEW_CONTEXT, false)] }, stall: "3 rounds" }),
	).toMatchObject({ action: "decide", blockers: [{ code: "review_stall" }, { code: "open_findings" }] });
	expect(triage({ ...orch, decisions: "pending", body: LISTED })).toMatchObject({
		action: "decide",
		blockers: [{ code: "decisions_pending" }],
	});
	expect(triage({ ...orch, branch: "quest-plan/x", body: "## Decisions\n\n- Agent: a\n" })).toMatchObject({
		action: "decide",
		blockers: [{ code: "unsettled_choices" }],
	});

	// `Orchestrator:` settles flagged review decisions on orchestrator repos, and on maintainer repos when no Ask first tripped
	const orchSettled = "## Review\n\n- `pick` `a.ts:1`: choose\n\n## Decisions\n\n- Orchestrator: `a.ts:1` stays\n";
	expect(triage({ ...orch, decisions: "pending", body: orchSettled })).toMatchObject({
		action: "merge_candidate",
		judge: [],
	});
	expect(land("auto_land", { ...orch, decisions: "pending", body: orchSettled }).action).toBe("land");
	expect(enqueue({ ...orch, decisions: "pending", body: orchSettled }).action).toBe("land");
	// Maintainer repo, no Ask first gate tripped (`askFirst: []`): `Orchestrator:` settles minor flagged items
	expect(triage({ decisions: "pending", body: orchSettled })).toMatchObject({
		action: "merge_candidate",
		judge: [],
	});
	expect(land("auto_land", { decisions: "pending", askFirst: [], body: orchSettled }).action).toBe("land");
	expect(enqueue({ decisions: "pending", body: orchSettled }).action).toBe("land");
	// Maintainer repo, Ask first tripped or unattested: `Orchestrator:` does NOT settle flagged items
	const pivoted = { ...clean.reviewRecord, askFirst: ["pivot" as const] };
	const unattested = { ...clean.reviewRecord, askFirst: null };
	expect(triage({ decisions: "pending", reviewRecord: pivoted, body: orchSettled }).action).toBe("ask_human");
	expect(triage({ decisions: "pending", reviewRecord: unattested, body: orchSettled }).action).toBe("dispatch_review");
	expect(
		triage({ body: orchSettled, reviewRecord: { ...clean.reviewRecord, state: "stale", head: OLD } }),
	).toMatchObject({
		action: "dispatch_review",
		blockers: [{ code: "stale_review" }],
	});
	expect(codes(land("auto_land", { decisions: "pending", askFirst: ["pivot"], body: orchSettled }))).toEqual([
		"decisions_pending",
		"ask_first",
	]);
	expect(codes(land("auto_land", { decisions: "pending", body: orchSettled }))).toEqual(["decisions_pending"]);
	expect(codes(enqueue({ decisions: "pending", reviewRecord: pivoted, body: orchSettled }))).toEqual([
		"ask_first",
		"decisions_pending",
	]);
	// On a maintainer repo, only `Orchestrator:` entries citing a flagged `## Review` `path:line` are exempt on a plan PR
	expect(triage({ branch: "quest-plan/x", body: "## Decisions\n\n- Orchestrator: a\n" }).action).toBe("ask_human");
	const planOrchReview =
		"## Review\n\n- `pick` `a.md:1`: minor\n\n## Decisions\n\n- Maintainer: a.md\n- Orchestrator: `a.md:1` minor\n";
	expect(enqueue({ branch: "quest-plan/x", routine: "plan", decisions: "pending", body: planOrchReview }).action).toBe(
		"land",
	);
	const planOrchExtra = `${planOrchReview}- Orchestrator: dropped Windows support\n`;
	const wholeFile = planOrchReview.replaceAll("a.md:1", "docs/[plan] file.md");
	const plan = { branch: "quest-plan/x", routine: "plan", body: wholeFile } as const;
	expect(triage(plan).action).toBe("merge_candidate");
	expect(enqueue(plan).action).toBe("land");
	const unrelated = { ...plan, body: `${wholeFile}- Orchestrator: \`docs/[plan] file.md:10\` other\n` };
	expect(codes(triage(unrelated))).toEqual(["unsettled_choices"]);
	expect(codes(enqueue(unrelated))).toEqual(["unsettled_choices"]);
	const mention = {
		...plan,
		body: "## Review\n\n- pick `quest/m0/new.md` minor\n\n## Decisions\n\n- Maintainer: add the quest\n- Orchestrator: drop Windows support from quest/m0/new.md\n",
	};
	expect(codes(triage(mention))).toEqual(["decisions_pending"]);
	expect(codes(enqueue(mention))).toEqual(["decisions_pending", "unsettled_choices"]);
	expect(triage({ branch: "quest-plan/x", routine: "plan", decisions: "pending", body: planOrchExtra })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "unsettled_choices" }],
	});
	expect(
		codes(enqueue({ branch: "quest-plan/x", routine: "plan", decisions: "pending", body: planOrchExtra })),
	).toEqual(["unsettled_choices"]);
	expect(triage({ ...orch, branch: "quest-plan/x", body: "## Decisions\n\n- Orchestrator: a\n" }).action).toBe(
		"merge_candidate",
	);

	// Semantic Ask first narrows to trust_boundary and irreversible; breaking titles pass cli_auto_enqueue while destructive migrations still block
	expect(triage({ ...orch, tracked: false }).judge).toEqual([]);
	expect(
		enqueue(
			{
				...orch,
				reviewRecord: { state: "current", head: HEAD, askFirst: ["pivot", "plan_override"] },
			},
			["src/app.ts"],
			"feat!: drop legacy",
		).action,
	).toBe("land");
	expect(
		codes(
			enqueue({
				...orch,
				reviewRecord: { state: "current", head: HEAD, askFirst: ["irreversible"] },
			}),
		),
	).toEqual(["ask_first"]);
	expect(
		codes(
			evaluatePr(
				{
					...clean,
					...orch,
					files: [{ path: "migrations/0001.sql", previous: null, change: "modified", added: "DROP TABLE legacy;" }],
					inBase: true,
					gated: true,
					queued: false,
					ambiguousMethod: false,
				},
				"cli_auto_enqueue",
			),
		),
	).toEqual(["destructive_migration"]);
	expect(
		codes(
			enqueue({
				...orch,
				reviewRecord: { state: "current", head: HEAD, askFirst: ["trust_boundary"] },
			}),
		),
	).toEqual(["ask_first"]);

	// Human-only gates ALWAYS stay ask_human / refused even when orchestratorDecisions is true
	expect(triage({ ...orch, waits: waitAction })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "maintainer_wait" }],
	});
	expect(triage({ ...orch, waits: waitPc })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "maintainer_wait" }],
	});
	// A Maintainer (action) item with a malformed choice list still stays human-only.
	const actionWithChoices = handBackWaits(
		"## Waiting\n\n- Maintainer (action): rotate key?\n  - Now (Recommended) - rotate\n  - Later - defer\n",
	);
	expect(triage({ ...orch, waits: actionWithChoices })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "maintainer_wait" }],
	});
	// A fork author without push access never gets `decide` on upstream maintainer questions.
	const ownFork = {
		...orch,
		author: { login: "stranger", access: "read" as const },
		viewer: { login: "stranger", push: false },
	};
	expect(triage({ ...ownFork, waits: waitDecision }).action).toBe("ask_human");
	expect(triage({ ...ownFork, locked: true }).action).toBe("ask_human");
	expect(
		triage({ ...ownFork, checks: { ...clean.checks, failing: [check(REVIEW_CONTEXT, false)] }, stall: "3 rounds" })
			.action,
	).toBe("ask_human");
	expect(triage({ ...orch }, ["AGENTS.md"])).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "agent_rules" }],
	});
	expect(codes(enqueue({ ...orch }, ["AGENTS.md"]))).toEqual(["agent_rules"]);
	expect(triage({ ...orch, questDrop: "it drops quest/m1/old.md" })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "quest_drop" }],
	});
	expect(triage({ ...orch, exempt: true, questDrop: "it drops quest/m1/old.md" }).action).toBe("merge_candidate");
	expect(codes(land("auto_land", { ...orch, questDrop: "it drops quest/m1/old.md" }))).toEqual(["quest_drop"]);
	expect(land("auto_land", { ...orch, exempt: true, questDrop: "it drops quest/m1/old.md" }).action).toBe("land");
	expect(land("manual_land", { ...orch, questDrop: "it drops quest/m1/old.md" }).action).toBe("land");
	expect(
		codes(
			evaluatePr(
				{
					...clean,
					...orch,
					title: "chore: drop old quest",
					files: [{ path: "quest/m1/old.md", previous: null, change: "removed", added: "" }],
					inBase: true,
					gated: true,
					queued: false,
					ambiguousMethod: false,
				},
				"cli_auto_enqueue",
			),
		),
	).toContain("quest_drop");
	expect(codes(enqueue({ ...orch }, [".github/workflows/ci.yml"]))).toEqual(["protected_path"]);
	expect(codes(enqueue({ ...orch, repoDecisions: "it changes [repo] review" }, ["quest.toml"]))).toEqual([
		"repo_decisions",
	]);
	expect(triage({ ...orch, branch: "release-plz-2026-12-26" })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "release" }],
	});
	expect(triage({ ...orch, author: { login: "stranger", access: "read" }, securityPass: "clear" })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "contributor_pick" }],
	});
	expect(
		triage({ ...orch, author: { login: "stranger", access: "read" }, securityPass: "clear", locked: true }),
	).toMatchObject({ action: "ask_human", blockers: [{ code: "review_lock" }] });
	expect(triage({ ...orch, reviewDecision: "changes_requested" })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "changes_requested" }],
	});
	expect(triage({ ...orch, optOut: "auto_merge = false" })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "auto_merge_off" }],
	});
	expect(triage({ ...orch, awaitingPick: true })).toMatchObject({
		action: "ask_human",
		blockers: [{ code: "awaiting_pick" }],
	});
	expect(
		triage({ ...orch, landingStopped: { reason: "manual", actor: "alice", at: AT, head: OLD, rerun: true } }),
	).toMatchObject({ action: "ask_human", blockers: [{ code: "manual_dequeue" }] });
});

/** Why a PR from `branch` drops a quest, given `-removed`, `+added`, `~modified`, and `old>new` paths. */
const drops = (branch: string | undefined, ...paths: string[]) =>
	questDropReason(
		paths.map((spec) => {
			const [previous, path] = spec.split(">");
			if (path !== undefined) return { path, previous, change: "renamed" };
			const change = ({ "-": "removed", "+": "added", "~": "modified" } as const)[spec[0] as "-" | "+" | "~"];
			return { path: spec.slice(1), change };
		}),
		branch,
	);

test("a PR that only drops quests needs a person, whatever branch it comes from", () => {
	const old = "it drops quest/m1/old.md";
	for (const branch of [undefined, "chore/tidy", "quest-plan/tidy", "quest/m1/other", "quest/m1/old"]) {
		expect(drops(branch, "-quest/m1/old.md")).toBe(old);
		// `quest rm` drops the links to it, which delivers nothing.
		expect(drops(branch, "-quest/m1/old.md", "~quest/m1/other.md", "~quest/m1/README.md")).toBe(old);
	}
	expect(drops(undefined, "-quest/m1/old.md", "-quest/m1/old/diagram.png")).toBe(old);
	expect(drops(undefined, "-quest/m1/old.md", "+docs/decisions/drop-old.md", "~README.md")).toBe(old);
	expect(drops(undefined, "quest/m1/old.md>docs/old.md")).toBe(old);
	expect(drops("quest/m1/foo/a", "-quest/m1/foo/a.md", "-quest/m1/foo/README.md")).toBe(
		"it drops 2 quests (quest/m1/foo/a.md, quest/m1/foo/README.md)",
	);
	expect(drops(undefined, "-quest/a.md", "-quest/b.md", "-quest/c.md", "-quest/d.md")).toBe(
		"it drops 4 quests (quest/a.md, quest/b.md, quest/c.md, ...)",
	);
	expect(drops("retire/quest/m1/old", "-quest/m1/old.md")).toBe(old);
	expect(drops(undefined)).toBeNull();
	expect(drops(undefined, "~quest/m1/parked.md")).toBeNull();
	expect(drops(undefined, "-quest/m1/old.md", "~src/app.ts")).toBeNull();
	expect(drops(undefined, "-quest/m1/old.md", "~packages/cli/src/quest/tree.ts")).toBeNull();
});

test("a claim that delivers something finishes its own quest and its epics, and no other", () => {
	for (const folder of ["", "app/"]) {
		const own = [`-${folder}quest/m1/foo/a.md`, `-${folder}quest/m1/foo/README.md`];
		for (const delivered of ["~docs/guide.md", "+README.md", `+${folder}quest/m2/next.md`]) {
			expect(drops("quest/m1/foo/a", ...own, delivered)).toBeNull();
			expect(drops("quest/m1/foo/a", ...own, delivered, `-${folder}quest/m1/other.md`)).toBe(
				`it drops ${folder}quest/m1/other.md`,
			);
		}
		expect(drops("quest/m1/foo/a", ...own)).toContain("it drops 2 quests");
	}
	expect(drops("quest/m1/foo/README", "-quest/m1/foo/README.md", "~docs/guide.md")).toBeNull();
	// Moving another quest is no delivery.
	expect(drops("quest/m1/a", "-quest/m1/a.md", "-quest/m1/b.md", "+quest/m2/b.md")).toBe("it drops quest/m1/a.md");
});

test("an added quest accounts for one it moves or splits, never for an unrelated drop", () => {
	expect(drops(undefined, "-quest/m1/a.md", "+quest/m2/a.md")).toBeNull();
	expect(drops(undefined, "-quest/m1/a.md", "+quest/m1/a/README.md", "+quest/m1/a/one.md")).toBeNull();
	expect(drops(undefined, "-quest/m1/a.md", "+quest/m1/a-one.md", "+quest/m1/a-two.md")).toBeNull();
	expect(
		drops(undefined, "-quest/m1/e/README.md", "-quest/m1/e/a.md", "+quest/m2/e/README.md", "+quest/m2/e/a.md"),
	).toBe(null);
	expect(drops(undefined, "quest/m1/a.md>quest/m2/renamed.md")).toBeNull();
	expect(drops(undefined, "-quest/m1/old.md", "+quest/m1/unrelated.md")).toBe("it drops quest/m1/old.md");
	expect(drops(undefined, "-quest/m1/a.md", "+quest/m2/a.md", "-quest/m1/old.md")).toBe("it drops quest/m1/old.md");
	// One move cannot stand in for two drops.
	expect(drops(undefined, "-quest/m1/a.md", "-quest/m2/a.md", "+quest/m3/a.md")).toBe("it drops quest/m2/a.md");
});

const UNPICKED = ["auto_land", "queue_tick"] as const;

test("a tripped Ask first gate takes a person's pick, and only trust_boundary and irreversible where the orchestrator decides", () => {
	for (const mode of UNPICKED)
		for (const orchestratorDecisions of [false, true]) {
			for (const gate of ASK_FIRST_GATES) {
				const given: Changes = { askFirst: [gate], orchestratorDecisions };
				const stops = !orchestratorDecisions || gate === "trust_boundary" || gate === "irreversible";
				expect(land(mode, given).blockers).toEqual(
					stops ? [{ code: "ask_first", detail: `its review tripped Ask first gates: ${gate}` }] : [],
				);
				expect(land(mode, { ...given, landPick: true }).action).toBe("land");
				expect(land(mode, { ...given, exempt: true }).action).toBe("land");
				expect(land("manual_land", given).action).toBe("land");
			}
			// A review that attests nothing fails closed under either, and one nobody has read yet says nothing.
			expect(codes(land(mode, { askFirst: null, orchestratorDecisions }))).toEqual(["ask_first"]);
			expect(land(mode, { askFirst: null, orchestratorDecisions, landPick: true }).action).toBe("land");
			expect(land(mode, { askFirst: [], orchestratorDecisions }).action).toBe("land");
			expect(land(mode, { orchestratorDecisions }).action).toBe("land");
		}
});

test("a breaking title takes a person's pick unless the orchestrator decides, whoever wrote the PR", () => {
	for (const mode of UNPICKED) {
		for (const title of ["feat!: x", "feat(api)!: x", "feat!(api): x"]) {
			expect(codes(land(mode, { title, orchestratorDecisions: false }))).toEqual(["breaking"]);
			// No review judges an exempt PR, but its title still says what it breaks.
			expect(codes(land(mode, { title, orchestratorDecisions: false, exempt: true }))).toEqual(["breaking"]);
			expect(land(mode, { title, orchestratorDecisions: false, landPick: true }).action).toBe("land");
			expect(land(mode, { title, orchestratorDecisions: true }).action).toBe("land");
		}
		expect(land(mode, { title: "fix: stop! now", orchestratorDecisions: false }).action).toBe("land");
	}
});

test("no pick lands a ## Waiting section", () => {
	const body = "## Waiting\n\n- [x] Maintainer: which?\n";
	for (const mode of ["manual_land", ...UNPICKED] as const)
		expect(codes(land(mode, { body, landPick: true, exempt: true }))).toEqual(["maintainer_wait"]);
});

test("a ## Review item lands once its own entry or a person's pick settles it, even beside a clear review", () => {
	const decided = "\n## Decisions\n\n- Maintainer: `justfile:12` stays\n";
	const listed = (item: string) => `## Review\n\n${item}\n${decided}`;
	for (const mode of UNPICKED)
		for (const decisions of ["pending", "clear"] as const) {
			expect(land(mode, { decisions, body: listed("- pick `justfile:12`: keep it?") }).action).toBe("land");
			for (const item of ["- pick `other:3`: keep it?", "- pick keep the flag?", "Keep the flag?"]) {
				expect(codes(land(mode, { decisions, body: listed(item) }))).toEqual(["decisions_pending"]);
				expect(land(mode, { decisions, body: listed(item), landPick: true }).action).toBe("land");
			}
		}
});

test("a pick clears only what a person decides by making it", () => {
	const given: Changes = {
		landPick: true,
		signals: [signal],
		unreviewed: "x",
		uncleared: "y",
		afkUnsure: 1,
		agentRules: "z",
	};
	expect(codes(land("queue_tick", given))).toEqual([
		"afk_unsure",
		"signal",
		"unreviewed",
		"security_pass",
		"agent_rules",
	]);
	expect(pickNeeded({ ...clean, ...given, trusted: true })).toEqual([]);
});

test("only a quest.toml [repo] decisions edit needs a manual pick", () => {
	for (const mode of ["auto_land", "queue_tick"] as const) {
		expect(codes(land(mode, { repoDecisions: "it changes [repo] decisions in quest.toml" }))).toEqual([
			"repo_decisions",
		]);
		expect(land(mode, { repoDecisions: "it changes [repo] decisions in quest.toml", manualPick: true }).action).toBe(
			"land",
		);
	}
});

test("manual pins use the same SHA comparison as head movement", () => {
	const given = {
		manualPick: true,
		picked: HEAD.toUpperCase(),
		agentRules: "rules",
		repoDecisions: "owner",
		questDrop: "drop",
		destructiveMigration: "migration",
	};
	for (const mode of UNPICKED) expect(land(mode, given).action).toBe("land");
});
