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
/** The gates on what a PR changes, which only a person's pick of its exact head clears. */
const FILE_GATES = ["agent_rules", "destructive_migration", "protected_path", "quest_drop", "repo_decisions"];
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
	protectedPath: null,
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
	protectedPath: boolean;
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
	protectedPath: fc.boolean(),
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
		protectedPath: given.protectedPath ? "it changes a workflow" : null,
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
	protectedPath: false,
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
		"protectedPath",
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
			case "protectedPath":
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

/** What triage and `quest pr ready` read of a PR whose files give `facts` their file gates, with no reason read yet. */
function unpickedFacts(facts: LandFacts): { triageFacts: TriageFacts; enqueueFacts: EnqueueFacts } {
	const file = (path: string, change = "modified", added = "", previous: string | null = null) => ({
		path,
		previous,
		change,
		added,
	});
	const files = [
		...(facts.repoDecisions ? [file("quest.toml", "modified", "decisions")] : []),
		...(facts.questDrop ? [file("quest/m0/old.md", "removed")] : []),
		...(facts.agentRules ? [file("AGENTS.md", "modified", "rules")] : []),
		// Moved away, so only the rename's old side is protected.
		...(facts.protectedPath ? [file("docs/ci.md", "renamed", "", ".github/workflows/ci.yml")] : []),
		...(facts.destructiveMigration ? [file("migrations/001.sql", "modified", "DROP TABLE old")] : []),
	];
	// A quest drop is one only when nothing but planning changes.
	if (!facts.questDrop) files.push(file("src/a.ts"));
	const shared = {
		...triageBase,
		...facts,
		agentRules: undefined,
		protectedPath: undefined,
		reviewRecord: { ...triageBase.reviewRecord, askFirst: facts.askFirst },
		checks: {
			state: "success",
			passed: 2,
			failing: facts.checks.failing,
			pending: facts.checks.pending,
			expected: [],
		},
	};
	return {
		triageFacts: {
			...shared,
			files: files.flatMap(({ path, previous }) => (previous === null ? [path] : [path, previous])),
		} as unknown as TriageFacts,
		enqueueFacts: { ...shared, inBase: true, files } as unknown as EnqueueFacts,
	};
}

test("a file gate that stops quest pr ready stops every unpicked landing and is never a merge candidate", () => {
	const seen = new Set<string>();
	fc.assert(
		fc.property(factsArbitrary, fc.boolean(), (seed, clean) => {
			// Half the PRs are blocked by their files alone, which nothing else can then refuse for.
			const { repoDecisions, agentRules, protectedPath, questDrop, destructiveMigration } = seed;
			const gates = { repoDecisions, agentRules, protectedPath, questDrop, destructiveMigration };
			const { orchestratorDecisions, landPick } = seed;
			const given = clean ? { ...compatibleFacts(seed), ...gates, orchestratorDecisions, landPick } : seed;
			const facts = { ...makeFacts(given), manualPick: false, exempt: false };
			const { triageFacts, enqueueFacts } = unpickedFacts(facts);
			const gated = codes(evaluatePr(enqueueFacts, "cli_auto_enqueue")).filter((code) => FILE_GATES.includes(code));
			const expected = Object.values(gates).some(Boolean);
			if (!questDrop) expect(gated.length > 0).toBe(expected);
			const triaged = evaluatePr(triageFacts, "triage");
			for (const mode of ["auto_land", "queue_tick"] as const) {
				const verdict = codes(mode === "auto_land" ? evaluatePr(facts, mode) : evaluatePr(facts, mode));
				for (const code of gated) expect(verdict).toContain(code);
				// A pick of this head clears each, and a pick of any other none.
				const picked = { ...facts, manualPick: true };
				const cleared = codes(mode === "auto_land" ? evaluatePr(picked, mode) : evaluatePr(picked, mode));
				for (const code of gated) expect(cleared.includes(code)).toBe(facts.head !== facts.picked);
			}
			if (gated.length === 0) return;
			for (const code of gated) seen.add(code);
			expect(triaged.action).not.toBe("merge_candidate");
			if (!clean) return;
			expect(triaged).toMatchObject({ action: "ask_human", decidable: false });
			expect(codes(triaged)).toEqual(expect.arrayContaining(gated));
		}),
		{ seed: 7, numRuns: 1_000 },
	);
	expect([...seen].sort()).toEqual([...FILE_GATES].sort());
});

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
			const { triageFacts, enqueueFacts } = unpickedFacts(facts);
			const triaged = evaluatePr(triageFacts, "triage");
			const automatic = evaluatePr(facts, "auto_land");
			const tick = evaluatePr(facts, "queue_tick");
			if (triaged.action === "merge_candidate") {
				triageAccepted++;
				expect(automatic.action).toBe("land");
			}
			const enqueued = evaluatePr(enqueueFacts, "cli_auto_enqueue");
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
				["protected_path", facts.protectedPath],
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
				(facts.protectedPath !== null && !facts.manualPick) ||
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
