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
	orchestratorDecisions: false,
};

type GeneratedFacts = {
	state: "open" | "closed";
	head: string;
	picked: string;
	awaitingPick: boolean;
	holds: { label: string }[];
	afkUnsure: number;
	failed: boolean;
	pending: boolean;
	unreviewed: boolean;
	uncleared: boolean;
	decisions: LandFacts["decisions"];
	askFirst: LandFacts["askFirst"];
	breaking: boolean;
	agentRules: boolean;
	questDrop: boolean;
	destructiveMigration: boolean;
	manualPick: boolean;
	orchestratorDecisions: boolean;
	trusted: boolean;
	mergeQueue: boolean;
};

const factsArbitrary: fc.Arbitrary<GeneratedFacts> = fc.record({
	state: fc.constantFrom("open", "closed"),
	head: fc.constantFrom(HEAD, OLD),
	picked: fc.constantFrom(HEAD, OLD),
	awaitingPick: fc.boolean(),
	holds: fc.boolean().map((held) => (held ? [{ label: "quest:active" }] : [])),
	afkUnsure: fc.nat({ max: 1 }),
	failed: fc.boolean(),
	pending: fc.boolean(),
	unreviewed: fc.boolean(),
	uncleared: fc.boolean(),
	decisions: fc.constantFrom<LandFacts["decisions"]>("clear", "pending"),
	askFirst: fc.constantFrom<LandFacts["askFirst"]>([], ["pivot"], ["trust_boundary"], null),
	breaking: fc.boolean(),
	agentRules: fc.boolean(),
	questDrop: fc.boolean(),
	destructiveMigration: fc.boolean(),
	manualPick: fc.boolean(),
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
		unreviewed: given.unreviewed ? "review needed" : null,
		uncleared: given.uncleared ? "security pass missing" : null,
		mergeQueue: given.mergeQueue ? {} : null,
		title: given.breaking ? "feat!: x" : "fix: x",
		agentRules: given.agentRules ? "it changes agent instructions" : null,
		questDrop: given.questDrop ? "it drops a quest" : null,
		destructiveMigration: given.destructiveMigration ? "it drops stored data" : null,
	} as LandFacts;
}

const codes = (verdict: { blockers: readonly { code: string }[] }) => verdict.blockers.map(({ code }) => code);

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
	fc.assert(
		fc.property(factsArbitrary, (given) => {
			const facts = makeFacts(given);
			const changedFiles = [
				...(given.questDrop ? [{ path: "quest/m0/old.md", previous: null, change: "removed", added: "" }] : []),
				...(given.agentRules ? [{ path: "AGENTS.md", previous: null, change: "modified", added: "rules" }] : []),
				...(given.destructiveMigration
					? [{ path: "migrations/001.sql", previous: null, change: "modified", added: "DROP TABLE old" }]
					: []),
				...(!given.questDrop && !given.agentRules && !given.destructiveMigration
					? [{ path: "src/a.ts", previous: null, change: "modified", added: "" }]
					: []),
			];
			const triageFacts = {
				...triageBase,
				...facts,
				reviewRecord: { ...triageBase.reviewRecord, askFirst: given.askFirst },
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
			if (triaged.action === "merge_candidate") expect(automatic.action).toBe("land");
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
			if (enqueued.action === "land") expect(automatic.action).toBe("land");
		}),
		{ seed: 3, numRuns: 1_000 },
	);
});

test("unsafe contributor heads fail closed before automatic landing", () => {
	fc.assert(
		fc.property(factsArbitrary, (given) => {
			const facts = makeFacts(given);
			const verdict = evaluatePr(facts, "auto_land");
			if (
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

test("every policy verdict reports the same idle reason as the standalone reducer", () => {
	fc.assert(
		fc.property(factsArbitrary, (given) => {
			const facts = makeFacts(given);
			const verdict = evaluatePr(facts, "auto_land");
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
				}),
			);
		}),
		{ seed: 2, numRuns: 1_000 },
	);
});
