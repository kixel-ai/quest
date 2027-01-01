import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { type EnqueueFacts, evaluatePr, idleReason, type LandFacts, type TriageFacts } from "../src/pr-policy";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const check = (name: string, required = true) => ({ name, required, result: "failure" as const, url: null });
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
	landingStopped: object | null;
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
	landingStopped: fc.boolean().map((stopped) => (stopped ? {} : null)),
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

function makeFacts(given: GeneratedFacts): LandFacts {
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
	} as LandFacts;
}

const codes = (verdict: { blockers: readonly { code: string }[] }) => verdict.blockers.map(({ code }) => code);

const compatibleFacts = (given: GeneratedFacts): GeneratedFacts => ({
	...given,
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

function addBlockers(given: GeneratedFacts, blockers: readonly string[]): GeneratedFacts {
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
				result.landingStopped = {
					reason: "manual",
					actor: "writer",
					at: "2026-12-30T00:00:00Z",
					head: HEAD,
					rerun: false,
				};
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
			const facts = makeFacts(addBlockers(compatibleFacts(seed), blockers));
			const changedFiles = [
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
