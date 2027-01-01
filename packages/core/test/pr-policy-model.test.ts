import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
	type EnqueueFacts,
	evaluatePr,
	idleReason,
	type LandFacts,
	type QueueFacts,
	type TriageFacts,
} from "../src/pr-policy";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const check = (name: string, required = true) => ({ name, required, result: "failure" as const, url: null });
const stopReasons = [
	"manual",
	"manually_disabled",
	"merge_conflict",
	"failed_checks",
	"checks_timed_out",
	"changes_requested",
	"unresolved_conversations",
	"head_moved",
	"restore_refused",
	"not_pinned",
	"tree_mismatch",
	"merge_refused",
	"fork_head",
	"unanswered_signal",
	"afk_unsure",
	"unreviewed",
	"security_pass",
	"agent_rules",
	"quest_drop",
	"destructive_migration",
	"protected_path",
	"repo_decisions",
	"caused_by",
	"decisions_pending",
	"ask_first",
	"breaking",
	"maintainer_wait",
] as const;
const stopArbitrary = fc.record({
	reason: fc.constantFrom(...stopReasons),
	actor: fc.constant("queue"),
	at: fc.constant("2026-12-30T00:00:00Z"),
	head: fc.constantFrom(HEAD, OLD, null),
	rerun: fc.boolean(),
});
const base: Partial<LandFacts> = {
	state: "open",
	head: HEAD,
	picked: HEAD,
	holds: [],
	starterHold: null,
	abandoned: false,
	waits: [],
	mergeQueue: null,
	autoMerge: null,
	mergeable: "mergeable",
	checks: { failing: [], pending: [] },
	body: "",
	afkUnsure: 0,
	reviewDecision: null,
	signals: [],
	unreviewed: null,
	uncleared: null,
	trusted: true,
	decisions: "clear",
	askFirst: [],
	title: "fix: x",
	awaitingPick: false,
	agentRules: null,
	questDrop: null,
	repoDecisions: null,
	exempt: false,
	destructiveMigration: null,
	manualPick: false,
	landPick: false,
	orchestratorDecisions: false,
};

type GeneratedFacts = {
	state: "open" | "closed";
	head: string;
	picked: string;
	draft: boolean;
	mergeable: string;
	awaitingPick: boolean;
	holds: { label: string }[];
	starterHold: { age?: string } | null;
	abandoned: boolean;
	waits: unknown[];
	locked: boolean;
	landingStopped: EnqueueFacts["landingStopped"];
	body: string;
	branch: string;
	repoDecisions: boolean;
	autoMerge: { head: string | null } | null;
	afkUnsure: number;
	failed: boolean;
	pending: boolean;
	reviewDecision: string | null;
	signals: boolean;
	unreviewed: boolean;
	uncleared: boolean;
	decisions: LandFacts["decisions"];
	askFirst: LandFacts["askFirst"];
	breaking: boolean;
	untitled: boolean;
	titlePolicy: string | null;
	agentRules: boolean;
	questDrop: boolean;
	destructiveMigration: boolean;
	manualPick: boolean;
	landPick: boolean;
	orchestratorDecisions: boolean;
	trusted: boolean;
	mergeQueue: boolean;
};

const factsArbitrary: fc.Arbitrary<GeneratedFacts> = fc.record({
	state: fc.constantFrom("open", "closed"),
	head: fc.constantFrom(HEAD, OLD),
	picked: fc.constantFrom(HEAD, OLD),
	draft: fc.boolean(),
	mergeable: fc.constantFrom("mergeable", "conflicting", "unknown"),
	awaitingPick: fc.boolean(),
	holds: fc.boolean().map((held) => (held ? [{ label: "quest:active" }] : [])),
	starterHold: fc.boolean().map((held) => (held ? {} : null)),
	abandoned: fc.boolean(),
	waits: fc.constantFrom<unknown[]>(
		[],
		[{ line: 1, party: "Maintainer", text: "decide", kind: "prose" }],
		[{ line: 1, party: "outside", text: "wait", kind: "prose" }],
	),
	locked: fc.boolean(),
	landingStopped: fc.option(stopArbitrary),
	body: fc.constantFrom(
		"",
		"## Review\n\n- pick a.ts:12 ship it?",
		"## Waiting\n\n- Maintainer: choose",
		"## Summary\n\nDone",
	),
	branch: fc.constantFrom("quest/m0/work", "retire/quest/m0/old"),
	repoDecisions: fc.boolean(),
	autoMerge: fc.option(fc.record({ head: fc.option(fc.constantFrom(HEAD, OLD), { nil: null }) }), { nil: null }),
	afkUnsure: fc.nat({ max: 1 }),
	failed: fc.boolean(),
	pending: fc.boolean(),
	reviewDecision: fc.constantFrom<string | null>(null, "changes_requested", "approved"),
	signals: fc.boolean(),
	unreviewed: fc.boolean(),
	uncleared: fc.boolean(),
	decisions: fc.constantFrom<LandFacts["decisions"]>("clear", "pending"),
	askFirst: fc.constantFrom<LandFacts["askFirst"]>([], ["pivot"], ["trust_boundary"], ["irreversible"], null),
	breaking: fc.boolean(),
	untitled: fc.boolean(),
	titlePolicy: fc.constantFrom(null, "release-plz.toml"),
	agentRules: fc.boolean(),
	questDrop: fc.boolean(),
	destructiveMigration: fc.boolean(),
	manualPick: fc.boolean(),
	landPick: fc.boolean(),
	orchestratorDecisions: fc.boolean(),
	trusted: fc.boolean(),
	mergeQueue: fc.boolean(),
});

function makeFacts(given: GeneratedFacts): LandFacts & QueueFacts {
	return {
		...base,
		...given,
		checks: {
			failing: given.failed ? [check("CI")] : [],
			pending: given.pending ? [check("CI")] : [],
		},
		reviewDecision: given.reviewDecision,
		signals: given.signals
			? [{ kind: "finding", url: "https://example.test/signal", author: "reviewer", text: "signal" }]
			: [],
		unreviewed: given.unreviewed ? "review needed" : null,
		uncleared: given.uncleared ? "security pass missing" : null,
		mergeQueue: given.mergeQueue ? {} : null,
		title: given.untitled ? "Add x" : given.breaking ? "feat!: x" : "fix: x",
		agentRules: given.agentRules ? "it changes agent instructions" : null,
		questDrop: given.questDrop ? "it drops a quest" : null,
		destructiveMigration: given.destructiveMigration ? "it drops stored data" : null,
		repoDecisions: given.repoDecisions ? "changes decision owner" : null,
	} as LandFacts & QueueFacts;
}

const codes = (verdict: { blockers: readonly { code: string }[] }) => verdict.blockers.map(({ code }) => code);

const compatibleFacts = (given: GeneratedFacts): GeneratedFacts => ({
	...given,
	body: "",
	repoDecisions: false,
	state: "open",
	head: HEAD,
	picked: HEAD,
	draft: false,
	mergeable: "mergeable",
	awaitingPick: false,
	holds: [],
	starterHold: null,
	abandoned: false,
	waits: [],
	locked: false,
	landingStopped: null,
	autoMerge: null,
	afkUnsure: 0,
	failed: false,
	pending: false,
	reviewDecision: null,
	signals: false,
	unreviewed: false,
	uncleared: false,
	decisions: "clear",
	askFirst: [],
	breaking: false,
	untitled: false,
	agentRules: false,
	questDrop: false,
	destructiveMigration: false,
	manualPick: false,
	landPick: false,
	orchestratorDecisions: false,
	trusted: true,
	mergeQueue: false,
});

const blockerArbitrary = fc.uniqueArray(
	fc.constantFrom(
		"awaitingPick",
		"repoDecisions",
		"body",
		"questDrop",
		"agentRules",
		"destructiveMigration",
		"hold",
		"failed",
		"pending",
		"mergeQueue",
		"wait",
		"locked",
		"landingStopped",
		"signal",
		"changesRequested",
		"afkUnsure",
		"untitled",
	),
	{ maxLength: 2 },
);

function addBlockers(given: GeneratedFacts, blockers: readonly string[], seed: GeneratedFacts): GeneratedFacts {
	const result = { ...given };
	for (const blocker of blockers)
		switch (blocker) {
			case "hold":
				result.holds = [{ label: "quest:active" }];
				break;
			case "failed":
				result.failed = true;
				break;
			case "pending":
				result.pending = true;
				break;
			case "mergeQueue":
				result.mergeQueue = true;
				break;
			case "wait":
				result.waits = [{ line: 1, party: "outside", text: "wait", kind: "prose" }];
				break;
			case "locked":
				result.locked = true;
				break;
			case "landingStopped":
				result.landingStopped = seed.landingStopped;
				break;
			case "body":
				result.body = seed.body;
				break;
			case "repoDecisions":
			case "agentRules":
			case "questDrop":
			case "destructiveMigration":
				result[blocker] = true;
				break;
			case "signal":
				result.signals = true;
				break;
			case "changesRequested":
				result.reviewDecision = "changes_requested";
				break;
			case "afkUnsure":
				result.afkUnsure = 1;
				break;
			case "untitled":
				result.untitled = true;
				break;
			case "awaitingPick":
				result.awaitingPick = true;
				break;
		}
	return result;
}

const triageBase = {
	...base,
	draft: false,
	branch: "quest/m0/work",
	files: ["src/a.ts"],
	viewer: { login: "writer", push: true },
	stall: null,
	parking: null,
	landingStopped: null,
	tracked: true,
	reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: [] },
	securityPass: null,
	securityPassExempt: false,
	threads: [],
	resolvesThreads: false,
	optOut: null,
	routine: null,
	gated: true,
	queued: false,
	ambiguousMethod: false,
	author: { login: "writer", access: "write" },
	viewerCanPush: true,
};

test("automatic landing is a stricter subset of manual landing", () => {
	fc.assert(
		fc.property(factsArbitrary, (given) => {
			const facts = makeFacts(given);
			const manual = evaluatePr(facts, "manual_land");
			const automatic = evaluatePr(facts, "auto_land");
			if (automatic.action === "land") expect(manual.action).toBe("land");
			for (const code of codes(manual)) expect(codes(automatic)).toContain(code);
		}),
		{ seed: 0, numRuns: 1_000 },
	);
});

test("triage and CLI auto-enqueue acceptance imply automatic landing acceptance", () => {
	let triageAccepted = 0;
	let enqueueAccepted = 0;
	fc.assert(
		fc.property(factsArbitrary, blockerArbitrary, (seed, blockers) => {
			const facts = makeFacts(addBlockers(compatibleFacts(seed), blockers, seed));
			const changedFiles = [
				...(facts.repoDecisions
					? [{ path: "quest.toml", previous: null, change: "modified", added: "decisions" }]
					: []),
				...(facts.questDrop ? [{ path: "quest/m0/old.md", previous: null, change: "removed", added: "" }] : []),
				...(facts.agentRules ? [{ path: "AGENTS.md", previous: null, change: "modified", added: "rules" }] : []),
				...(facts.destructiveMigration
					? [{ path: "migrations/001.sql", previous: null, change: "modified", added: "DROP TABLE old" }]
					: []),
				...(!facts.questDrop && !facts.agentRules && !facts.destructiveMigration
					? [{ path: "src/a.ts", previous: null, change: "modified", added: "" }]
					: []),
			];
			const triageFacts = {
				...triageBase,
				...facts,
				reviewRecord: { ...triageBase.reviewRecord, askFirst: facts.askFirst },
				checks: {
					state: "success",
					passed: 2,
					failing: facts.checks.failing,
					pending: facts.checks.pending,
					expected: [],
				},
				files: changedFiles.map(({ path }) => path),
			} as unknown as TriageFacts;
			const triaged = evaluatePr(triageFacts, "triage");
			const automatic = evaluatePr(facts, "auto_land");
			const tick = evaluatePr(facts, "queue_tick");
			if (triaged.action === "merge_candidate") {
				triageAccepted++;
				expect(automatic.action).toBe("land");
			}
			const enqueueFacts = {
				...triageFacts,
				inBase: true,
				files: changedFiles,
				checks: {
					state: "success",
					passed: 2,
					failing: facts.checks.failing,
					pending: facts.checks.pending,
					expected: [],
				},
			};
			const enqueued = evaluatePr(enqueueFacts as unknown as EnqueueFacts, "cli_auto_enqueue");
			if (enqueued.action === "land") {
				enqueueAccepted++;
				expect(tick.action).toBe("land");
				expect(automatic.action).toBe("land");
			}
		}),
		{ seed: 3, numRuns: 1_000 },
	);
	expect(triageAccepted).toBeGreaterThan(0);
	expect(enqueueAccepted).toBeGreaterThan(0);
});

test("unsafe contributor heads fail closed before automatic landing", () => {
	fc.assert(
		fc.property(factsArbitrary, (given) => {
			const facts = makeFacts(given);
			const verdict = evaluatePr(facts, "auto_land");
			const tick = evaluatePr(facts, "queue_tick");
			const unpicked = !facts.manualPick || facts.head !== facts.picked;
			for (const [gate, reason] of [
				["repo_decisions", facts.repoDecisions],
				["agent_rules", facts.agentRules],
				["quest_drop", facts.questDrop],
				["destructive_migration", facts.destructiveMigration],
			] as const) {
				expect(codes(tick).includes(gate)).toBe(unpicked && reason !== null);
			}
			if (
				(!facts.landPick && (facts.askFirst?.includes("trust_boundary") || facts.askFirst?.includes("irreversible"))) ||
				facts.uncleared !== null ||
				facts.unreviewed !== null ||
				(facts.agentRules !== null && !facts.manualPick) ||
				(facts.questDrop !== null && !facts.manualPick) ||
				(facts.destructiveMigration !== null && !facts.manualPick)
			)
				expect(verdict.action).toBe("refuse");
		}),
		{ seed: 1, numRuns: 1_000 },
	);
});

test("contributors require a security pass and a human pick in triage", () => {
	let securityFailures = 0;
	let pickedContributors = 0;
	fc.assert(
		fc.property(
			factsArbitrary,
			fc.record({
				security: fc.constantFrom<"clear" | "failed" | null>("clear", "failed", null),
				reviewed: fc.boolean(),
			}),
			(given, contributor) => {
				const facts = makeFacts({ ...compatibleFacts(given), trusted: false });
				const verdict = evaluatePr(
					{
						...triageBase,
						...facts,
						author: { login: "contributor", access: "read" },
						securityPass: contributor.security,
						checks: { state: "success", passed: 2, failing: [], pending: [], expected: [] },
						reviewRecord: contributor.reviewed
							? { state: "current", head: HEAD, localReview: true, askFirst: [] }
							: null,
					} as unknown as TriageFacts,
					"triage",
				);
				expect(verdict.action).not.toBe("merge_candidate");
				if (contributor.security !== "clear") {
					securityFailures++;
					expect(codes(verdict)).toContain(
						contributor.security === "failed" ? "security_pass_failed" : "security_pass",
					);
				} else if (contributor.reviewed) {
					pickedContributors++;
					expect(codes(verdict)).toContain("contributor_pick");
				} else expect(codes(verdict)).toContain("missing_review");
				const enqueue = evaluatePr(
					{
						...triageBase,
						...facts,
						author: { login: "contributor", access: "read" },
						securityPass: contributor.security,
						reviewRecord: contributor.reviewed
							? { state: "current", head: HEAD, localReview: true, askFirst: [] }
							: null,
						inBase: true,
						files: [{ path: "src/a.ts", previous: null, change: "modified", added: "" }],
						checks: { state: "success", passed: 2, failing: [], pending: [], expected: [] },
					} as unknown as EnqueueFacts,
					"cli_auto_enqueue",
				);
				expect(enqueue.action).toBe("refuse");
			},
		),
		{ seed: 6, numRuns: 500 },
	);
	expect(securityFailures).toBeGreaterThan(0);
	expect(pickedContributors).toBeGreaterThan(0);
});

test("every policy verdict reports the same idle reason as the standalone reducer", () => {
	fc.assert(
		fc.property(factsArbitrary, (given) => {
			const facts = makeFacts(given);
			const verdict = evaluatePr(facts, "auto_land");
			const triage = evaluatePr(
				{
					...triageBase,
					...facts,
					checks: {
						state: "success",
						passed: 2,
						failing: facts.checks.failing,
						pending: facts.checks.pending,
						expected: [],
					},
					reviewRecord: { state: "current", head: facts.head, localReview: true, askFirst: facts.askFirst },
				} as unknown as TriageFacts,
				"triage",
			);
			expect(verdict.idleReason).toBe(
				idleReason({
					holds: facts.holds,
					starterHold: facts.starterHold,
					abandoned: facts.abandoned,
					mergeQueue: facts.mergeQueue,
					autoMerge: facts.autoMerge,
					mergeable: facts.mergeable,
					head: facts.head,
					checks: facts.checks,
					waits: facts.waits,
					locked: facts.locked,
				}),
			);
			expect(triage.idleReason).toBe(verdict.idleReason);
		}),
		{ seed: 2, numRuns: 1_000 },
	);
});

test("each queue stop is judged on the same head and rerun evidence as triage", () => {
	for (const reason of stopReasons)
		for (const head of [HEAD, OLD, null])
			for (const rerun of [false, true]) {
				const facts = {
					...triageBase,
					landingStopped: { reason, head, rerun, actor: "queue", at: "now" },
					checks: { failing: [], pending: [], expected: [], passed: 2, state: "success" },
				};
				const triage = evaluatePr(facts as unknown as TriageFacts, "triage");
				const enqueue = evaluatePr(
					{ ...facts, inBase: true, files: [] } as unknown as EnqueueFacts,
					"cli_auto_enqueue",
				);
				expect(enqueue.action === "land").toBe(triage.action === "merge_candidate");
			}
});
