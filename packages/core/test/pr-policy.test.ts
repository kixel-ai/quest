// The one landing policy: what each mode refuses, in which order, and that no two modes disagree on a shared gate.
import { expect, test } from "bun:test";

import { handBackWaits, settlesReview } from "../src/pr-body";
import {
	type EnqueueFacts,
	evaluatePr,
	idleReason,
	type LandFacts,
	QUEUE_CHECK,
	REVIEW_CONTEXT,
	type TriageFacts,
} from "../src/pr-policy";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const AT = "2026-12-20T00:00:00Z";
const check = (name: string, required = true) => ({ name, required, result: "failure", url: null });
const signal = { kind: "decision" as const, url: "https://github.com/o/r/pull/1#c", author: "w", text: "no" };
const LISTED = "## Review\n\n- pick: a\n";
const SETTLED = `${LISTED}\n## Decisions\n\n- Maintainer: a\n`;

/** A writer's reviewed quest PR nothing blocks, in any mode. */
const clean = {
	state: "open",
	draft: false,
	head: HEAD,
	picked: HEAD,
	branch: "quest/m0/a",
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
	reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: [] },
	securityPass: null,
	securityPassExempt: false,
	decisions: "clear",
	landingStopped: null,
	optOut: null,
	routine: null,
	tracked: true,
} satisfies Partial<TriageFacts> & Partial<EnqueueFacts>;
type Changes = Partial<Omit<TriageFacts, "files"> & Pick<LandFacts, "unreviewed" | "uncleared" | "trusted" | "state">>;

const triage = (given: Changes = {}, files = ["src/a.ts"]) =>
	evaluatePr(
		{ ...clean, stall: null, trivial: false, viewer: { login: "writer", push: true }, ...given, files, parking: null },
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
			gated: true,
			queued: false,
			ambiguousMethod: false,
		},
		"cli_auto_enqueue",
	);
const land = (mode: "manual_land" | "auto_land" | "queue_tick", given: Changes = {}) =>
	evaluatePr({ ...clean, unreviewed: null, uncleared: null, trusted: true, ...given }, mode);
const codes = ({ blockers }: { blockers: { code: string }[] }) => blockers.map(({ code }) => code);

test("a clean PR passes every mode", () => {
	expect(triage()).toMatchObject({ action: "merge_candidate", blockers: [], idleReason: "actionable" });
	expect(enqueue()).toMatchObject({ action: "land", blockers: [] });
	for (const mode of ["manual_land", "auto_land", "queue_tick"] as const)
		expect(land(mode)).toEqual({ action: "land", blockers: [], judge: [], idleReason: "actionable" });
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
	["a PR nobody picked", { awaitingPick: true }, "ask_human awaiting_pick", [null, "awaiting_pick", null, null]],
	[
		"a settled ## Waiting section",
		{ body: "## Waiting\n\n- [x] Maintainer: which?\n" },
		"dispatch_review cleared_wait",
		[null, "maintainer_wait", null, "maintainer_wait"],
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
		// Before the queue takes it, auto-merge waits for the approval.
		[null, null, "changes_requested", "changes_requested"],
	],
	[
		"flagged decisions no Review section lists",
		{ decisions: "pending" },
		"dispatch_review decisions_pending",
		[null, "decisions_pending", null, "decisions_pending"],
	],
	[
		"flagged decisions nobody settled",
		{ decisions: "pending", body: LISTED },
		"ask_human decisions_pending",
		[null, "decisions_pending", null, "decisions_pending"],
	],
	[
		"flagged decisions only an agent settled",
		{ decisions: "pending", body: `${LISTED}\n## Decisions\n\n- Advisor: a\n- Agent: b\n` },
		"ask_human decisions_pending",
		[null, "decisions_pending", null, "decisions_pending"],
	],
	[
		"flagged decisions the maintainer settled",
		{ decisions: "pending", body: SETTLED },
		"merge_candidate",
		[null, null, null, "decisions_pending"],
	],
	[
		"agent rules, skills, or context",
		{ agentRules: "it changes AGENTS.md, which steers agents" },
		"ask_human agent_rules",
		[null, "agent_rules", null, null],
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
	const parks: Changes = { decisions: "pending", routine: "park", branch: "quest-park/m0/a" };
	expect(triage(parks).action).toBe("merge_candidate");
	expect(enqueue(parks).action).toBe("land");
	expect(land("auto_land", parks).action).toBe("land");
	expect(codes(land("auto_land", { ...parks, trusted: false }))).toEqual(["decisions_pending"]);
});

test("only a review of its own diff or an unpicked landing guards a protected path", () => {
	const workflow = [".github/workflows/ci.yml"];
	const stale: Changes = { reviewRecord: { ...clean.reviewRecord, state: "stale", head: OLD } };
	// Settled edits to one still land by a coordinator's pick, and any edit since the review takes another.
	expect(triage({}, workflow).action).toBe("merge_candidate");
	expect(codes(triage({ ...stale, trivial: true }, workflow))).toEqual(["stale_review"]);
	expect(codes(triage(stale))).toEqual(["stale_review"]);
	expect(triage({ ...stale, trivial: true })).toMatchObject({ action: "merge_candidate", blockers: [] });
	for (const mode of ["manual_land", "auto_land", "queue_tick"] as const) {
		expect(codes(land(mode, { unreviewed: "needs a review" }))).toEqual(["unreviewed"]);
		expect(codes(land(mode, { uncleared: "has no pass" }))).toEqual(["security_pass"]);
	}
	for (const path of [...workflow, ".github/actions/a/action.yml", "CODEOWNERS", "app/quest.toml"])
		expect(codes(enqueue({}, [path]))).toEqual(["protected_path"]);
	expect(codes(enqueue({}, ["src/a.ts"], "feat(api)!: x"))).toEqual(["breaking"]);
});

test("agent rules, skills, and context require a human pick in triage, ready, and --auto, but manual land allows them", () => {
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
		expect(triaged.judge).toContain("trust_boundary");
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
		if (ready && !given.awaitingPick)
			expect([auto, candidate || codes(triaged)[0] === "checks_pending"]).toEqual([true, true]);
		if (auto) expect(manual).toBe(true);
		if (manual) expect(queue).toBe(true);
		// What --auto adds is exactly the label, the ## Waiting section, the unsettled decisions, and agent rules.
		const unsettled = given.decisions === "pending" && given.body !== SETTLED;
		expect(auto).toBe(
			manual && !given.awaitingPick && !given.body?.includes("## Waiting") && !unsettled && !given.agentRules,
		);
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
		"agent_rules",
	]);
	expect(codes(land("manual_land", all))).toEqual(
		auto.filter((code) => !["awaiting_pick", "maintainer_wait", "decisions_pending", "agent_rules"].includes(code)),
	);
});

test("a body that settles every cited item passes --auto, and any other settled one still leaves its coordinator to judge", () => {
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
				expect(action === "merge_candidate").toBe(lands);
				if (settlesReview(body)) expect(lands).toBe(true);
				if (lands) expect(judge.includes("flagged_decisions")).toBe(!settlesReview(body));
				seen.add(`${lands} ${settlesReview(body)}`);
			}
	expect([...seen].sort()).toEqual(["false false", "true false", "true true"]);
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
		judge: ["trust_boundary"],
	});
	expect(land("auto_land", { ...orch, decisions: "pending", body: orchSettled }).action).toBe("land");
	expect(enqueue({ ...orch, decisions: "pending", body: orchSettled }).action).toBe("land");
	// Maintainer repo, no Ask first gate tripped (`askFirst: []`): `Orchestrator:` settles minor flagged items
	expect(triage({ decisions: "pending", body: orchSettled })).toMatchObject({
		action: "merge_candidate",
		judge: ["plan_override", "pivot", "trust_boundary", "irreversible"],
	});
	expect(land("auto_land", { decisions: "pending", askFirst: [], body: orchSettled }).action).toBe("land");
	expect(enqueue({ decisions: "pending", body: orchSettled }).action).toBe("land");
	// Maintainer repo, Ask first tripped or unattested: `Orchestrator:` does NOT settle flagged items
	const pivoted = { ...clean.reviewRecord, askFirst: ["pivot" as const] };
	const unattested = { ...clean.reviewRecord, askFirst: null };
	expect(triage({ decisions: "pending", reviewRecord: pivoted, body: orchSettled }).action).toBe("ask_human");
	expect(triage({ decisions: "pending", reviewRecord: unattested, body: orchSettled }).action).toBe("ask_human");
	expect(codes(land("auto_land", { decisions: "pending", askFirst: ["pivot"], body: orchSettled }))).toEqual([
		"decisions_pending",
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

	// Semantic Ask first narrows to trust_boundary alone; breaking & destructive migrations pass cli_auto_enqueue
	expect(triage({ ...orch, tracked: false }).judge).toEqual(["trust_boundary"]);
	expect(
		enqueue(
			{
				...orch,
				reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: ["pivot", "irreversible"] },
			},
			["migrations/0001.sql"],
			"feat!: drop legacy",
		).action,
	).toBe("land");
	expect(
		codes(
			enqueue({
				...orch,
				reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: ["trust_boundary"] },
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
	expect(codes(enqueue({ ...orch }, [".github/workflows/ci.yml"]))).toEqual(["protected_path"]);
	expect(codes(enqueue({ ...orch }, ["quest.toml"]))).toEqual(["protected_path"]);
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
		triage({ ...orch, landingStopped: { reason: "manual", actor: "alice", at: AT, answered: false } }),
	).toMatchObject({ action: "ask_human", blockers: [{ code: "manual_dequeue" }] });
});
