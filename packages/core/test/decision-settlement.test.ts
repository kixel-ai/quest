// `quest pr decide --settle` lets an entry stop waiting for a person, so each rule here is what it may not relabel.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { afkUnsure, DECIDERS, decisionToken, patchPrBody } from "../src/pr-body";
import { type Settler, settlesReview, unsettledDecisions } from "../src/pr-body-policy";
import { type EnqueueFacts, evaluatePr, type TriageFacts } from "../src/pr-policy";

const HEAD = "a".repeat(40);
const bodyOf = (...entries: string[]) => `## Decisions\n\n${entries.join("\n")}\n`;

const facts = (body: string, orchestrator: boolean) => ({
	state: "open",
	head: HEAD,
	picked: HEAD,
	draft: false,
	title: "docs(quest): plan x",
	branch: "quest-plan/x",
	body,
	holds: [],
	starterHold: null,
	abandoned: false,
	waits: [],
	mergeQueue: null,
	autoMerge: null,
	mergeable: "mergeable",
	checks: { state: "success", passed: 2, failing: [], pending: [], expected: [] },
	afkUnsure: afkUnsure(body),
	reviewDecision: null,
	signals: [],
	threads: [],
	resolvesThreads: false,
	locked: false,
	landingStopped: null,
	decisions: "clear",
	reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: [] },
	securityPass: null,
	securityPassExempt: false,
	author: { login: "writer", access: "write" },
	viewer: { login: "writer", push: true },
	optOut: null,
	routine: "plan",
	tracked: false,
	inBase: true,
	gated: true,
	queued: false,
	ambiguousMethod: false,
	stall: null,
	files: ["quest/m0/x.md"],
	parking: null,
	orchestratorDecisions: orchestrator,
});
const triage = (body: string, orchestrator: boolean) =>
	evaluatePr(facts(body, orchestrator) as unknown as TriageFacts, "triage");
const enqueue = (body: string, orchestrator: boolean) =>
	evaluatePr({ ...facts(body, orchestrator), files: [] } as unknown as EnqueueFacts, "cli_auto_enqueue");

interface How {
	by?: Settler;
	text?: string | null;
	orchestrator?: boolean;
	expect?: string | null;
}
/** Settle the decision at `index`, by default with the token `body` lists it by. */
const settle = (body: string, index: number | null, how: How = {}) => {
	const { by = "maintainer", text = null, orchestrator = true } = how;
	const token = how.expect === undefined ? index && decisionToken(body, index) : how.expect;
	return patchPrBody(body, [{ op: "settle", index, expect: token || null, by, text, orchestrator, unsure: false }]);
};

const LABELS = ["Maintainer", "Orchestrator", "Advisor", "AFK", "AFK (unsure)", "Agent", "Triage", "Nobody"] as const;
type Label = (typeof LABELS)[number];
/** Who may settle each label on a base that lets the orchestrator decide, and on one that does not, as documented. */
const MAY: Record<Label, { delegated: readonly Settler[]; reserved: readonly Settler[] }> = {
	Maintainer: { delegated: [], reserved: [] },
	Orchestrator: { delegated: ["maintainer"], reserved: ["maintainer"] },
	Advisor: { delegated: [], reserved: [] },
	AFK: { delegated: ["maintainer", "orchestrator"], reserved: ["maintainer"] },
	"AFK (unsure)": { delegated: ["maintainer"], reserved: ["maintainer"] },
	Agent: { delegated: ["maintainer", "orchestrator"], reserved: ["maintainer"] },
	Triage: { delegated: [], reserved: [] },
	Nobody: { delegated: [], reserved: [] },
};

test("a plan lands exactly when each choice that blocks it was relabeled by someone allowed to", () => {
	const seen = { landed: 0, blocked: 0 };
	fc.assert(
		fc.property(
			fc.array(fc.tuple(fc.constantFrom(...LABELS), fc.constantFrom("x", "y", "z")), { minLength: 1, maxLength: 5 }),
			fc.array(fc.record({ at: fc.nat(4), by: fc.constantFrom<Settler>("maintainer", "orchestrator") }), {
				maxLength: 12,
			}),
			fc.boolean(),
			(choices, attempts, orchestrator) => {
				const model = choices.map(([label, text]) => ({ label: label as Label, text }));
				const written = () => bodyOf(...model.map(({ label, text }) => `- ${label}: ${text}`));
				let body = written();
				for (const { at, by } of attempts) {
					const entry = model[at % model.length]!;
					const allowed = MAY[entry.label][orchestrator ? "delegated" : "reserved"].includes(by);
					const attempt = () => settle(body, (at % model.length) + 1, { by, orchestrator });
					if (!allowed) expect(attempt).toThrow();
					else {
						body = attempt();
						entry.label = DECIDERS[by];
					}
					expect(body).toBe(written());
				}
				const blocks = model.some(
					({ label }) =>
						label === "Agent" ||
						label === "AFK" ||
						label === "AFK (unsure)" ||
						(label === "Orchestrator" && !orchestrator),
				);
				expect(unsettledDecisions(body, orchestrator).length > 0).toBe(blocks);
				expect(enqueue(body, orchestrator).blockers.some(({ code }) => code === "unsettled_choices")).toBe(blocks);
				expect(enqueue(body, orchestrator).action === "land").toBe(!blocks);
				expect(triage(body, orchestrator).action === "merge_candidate").toBe(!blocks);
				seen[blocks ? "blocked" : "landed"]++;
			},
		),
		{ seed: 7, numRuns: 3_000 },
	);
	expect(seen.landed).toBeGreaterThan(100);
	expect(seen.blocked).toBeGreaterThan(100);
});

test("whatever triage hands the orchestrator, the orchestrator can settle", () => {
	let decided = 0;
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...LABELS), { maxLength: 5 }), (labels) => {
			let body = bodyOf(...labels.map((label) => `- ${label}: x`));
			if (triage(body, true).action !== "decide") return;
			decided++;
			for (const { index } of unsettledDecisions(body, true)) body = settle(body, index, { by: "orchestrator" });
			expect(triage(body, true).action).toBe("merge_candidate");
		}),
		{ seed: 9, numRuns: 500 },
	);
	expect(decided).toBeGreaterThan(50);
});

describe("a token names one decision as it was listed", () => {
	const entry = "- Agent: adopt the option\n  ```ts\n  keep();\n  ```\n  - not the other";
	const body = bodyOf("- Agent: first", entry, "- Agent: last");
	const expected = decisionToken(body, 2)!;

	test.each([
		["its words", "adopt", "drop"],
		["its author", "- Agent: adopt", "- AFK: adopt"],
		["its code", "keep()", "remove()"],
		["a nested item", "not the other", "and the other"],
		["an added nested item", "  - not the other", "  - not the other\n  - and a third"],
		["an entry added above it", "- Agent: first", "- Agent: new\n- Agent: first"],
		["an entry removed above it", "- Agent: first\n", ""],
	])("so editing %s refuses it", (_, from, to) => {
		const edited = body.replace(from, to);
		expect(edited).not.toBe(body);
		expect(() => settle(edited, 2, { expect: expected })).toThrow(
			`decision ${expected} changed, moved, or was settled`,
		);
		expect(() => settle(edited, 2, { expect: expected, text: "x" })).toThrow("changed, moved, or was settled");
	});

	test("but rewrapping it, editing its neighbors, or GitHub's line endings do not", () => {
		expect(expected).toMatch(/^2:[0-9a-f]{8}$/);
		for (const edited of [
			body.replace("adopt the", "adopt\n  the"),
			body.replace("first", "changed"),
			body.replace("- Agent: last", "- Agent: last\n- Agent: new"),
			body.replaceAll("\n", "\r\n"),
		])
			expect(settle(edited, 2, { expect: expected })).toBe(edited.replace(/Agent(?=: adopt)/, "Maintainer"));
	});

	test("so a shift never settles another decision, wherever an entry is added or removed", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.string({ unit: fc.constantFrom("a", "b", "c"), minLength: 1, maxLength: 4 }), {
					minLength: 2,
					maxLength: 6,
				}),
				fc.nat(),
				fc.nat(),
				fc.boolean(),
				(texts, picked, edited, removes) => {
					const at = picked % texts.length;
					const token = decisionToken(bodyOf(...texts.map((text) => `- Agent: ${text}`)), at + 1);
					const live = [...texts];
					if (removes) live.splice(edited % texts.length, 1);
					else live.splice(edited % texts.length, 0, "new");
					const before = bodyOf(...live.map((text) => `- Agent: ${text}`));
					const attempt = () => settle(before, at + 1, { expect: token });
					if (live[at] !== texts[at]) expect(attempt).toThrow("changed, moved, or was settled");
					else expect(attempt()).toBe(before.replace(`Agent: ${texts[at]}\n`, `Maintainer: ${texts[at]}\n`));
				},
			),
		);
	});
});

describe("settling never answers a flagged ## Review decision by accident", () => {
	const review = "## Review\n\n- `pick` `src/a.ts:9`: keep the flag?\n- `pick` `src/b.ts:2`: and this?\n\n";

	test("so keeping the words of an entry that cites one needs --text", () => {
		for (const label of ["Agent", "AFK", "AFK (unsure)", "Orchestrator"]) {
			const body = `${review}${bodyOf(`- ${label}: keep src/a.ts:9`)}`;
			expect(() => settle(body, 1)).toThrow("decision 1 cites src/a.ts:9, which ## Review flags");
			expect(settle(body, 1, { text: "keep it" })).toBe(`${review}${bodyOf("- Maintainer: keep it")}`);
			expect(settle(body, 1, { text: "keep src/a.ts:9" })).toBe(`${review}${bodyOf("- Maintainer: keep src/a.ts:9")}`);
		}
		const elsewhere = `${review}${bodyOf("- Agent: keep src/c.ts:9")}`;
		expect(settle(elsewhere, 1)).toBe(elsewhere.replace("Agent", "Maintainer"));
	});

	test("even while another line makes ## Review malformed, which could be repaired later", () => {
		const body = `${review}No location here.\n\n${bodyOf("- Agent: keep src/a.ts:9")}`;
		expect(() => settle(body, 1)).toThrow("which ## Review flags");
	});

	test("whatever it cites, where, or replaces", () => {
		const PLACES = ["src/a.ts:9", "`src/b.ts:2`", "src/c.ts:1", "nothing"];
		let refused = 0;
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						label: fc.constantFrom("Agent", "AFK", "AFK (unsure)", "Maintainer"),
						place: fc.constantFrom(...PLACES),
						second: fc.option(fc.constantFrom(...PLACES), { nil: null }),
					}),
					{ minLength: 1, maxLength: 4 },
				),
				fc.boolean(),
				(entries, replaces) => {
					const open = `${review}${bodyOf(
						...entries.map(
							({ label, place, second }) => `- ${label}: on ${place}${second === null ? "" : `\n\n  and ${second}`}`,
						),
					)}`;
					let body = open;
					for (const { index } of unsettledDecisions(open, true))
						try {
							body = settle(body, index, { text: replaces ? "confirmed" : null });
						} catch {
							expect(replaces).toBe(false);
							refused++;
						}
					expect(settlesReview(body)).toBe(settlesReview(open));
				},
			),
			{ seed: 3, numRuns: 1_000 },
		);
		expect(refused).toBeGreaterThan(100);
	});
});

describe("settling relabels in place", () => {
	const body = bodyOf("- Agent: a", "- AFK (unsure): b", "- Orchestrator: c", "- Triage: d", "- Agent: a");
	const token = (index: number) => decisionToken(body, index)!;

	test("lists what is unsettled, by token and author", () => {
		const listed = `${token(1)}: Agent: a\n${token(2)}: AFK (unsure): b\n${token(5)}: Agent: a`;
		expect(() => settle(body, null)).toThrow(`name one decision to settle:\n${listed}`);
		expect(() => settle(body, null, { orchestrator: false })).toThrow(`${token(3)}: Orchestrator: c`);
		expect(() => settle(body, 9, { expect: "9:00000000" })).toThrow(`name one:\n${listed}`);
		expect(() => settle(bodyOf("- Maintainer: x"), null)).toThrow("no decision left to settle");
	});

	test("says why an entry is not one's to settle", () => {
		expect(() => settle(body, 2, { by: "orchestrator" })).toThrow("only the maintainer may settle decision 2");
		expect(() => settle(body, 3, { by: "orchestrator" })).toThrow("only the maintainer may settle decision 3");
		expect(() => settle(body, 1, { by: "orchestrator", orchestrator: false })).toThrow(
			'the base does not set [repo] decisions = "orchestrator"',
		);
		expect(() => settle(body, 4)).toThrow("needs no settling");
	});

	test("keeps the markup around a label, nested items, and code, and replaces every other word with --text", () => {
		for (const [from, kept] of [
			["- **Agent:** x", "- **Maintainer:** x"],
			["- `AFK:` x", "- `Maintainer:` x"],
			["- [ ] Agent: x", "- [ ] Maintainer: x"],
			["- **AFK** (unsure): x", "- **Maintainer**: x"],
			["* orchestrator: x\n  wrapped", "* Maintainer: x\n  wrapped"],
		] as const)
			expect(settle(bodyOf(from), 1)).toBe(bodyOf(kept));
		const long = bodyOf("- Agent: x\n\n  more\n\n  ```\n  code\n  ```\n\n  - Agent: nested\n\n  last", "- Agent: y");
		expect(settle(long, 1)).toBe(long.replace("Agent: x", "Maintainer: x"));
		expect(settle(long, 1, { text: "z" })).toBe(
			bodyOf("- Maintainer: z\n\n  ```\n  code\n  ```\n\n  - Agent: nested", "- Agent: y"),
		);
	});

	test("refuses markup it cannot relabel, and a --text that says more than one decision", () => {
		expect(() => settle(bodyOf("- <b>Agent</b>: x"), 1)).toThrow("settle it with --text");
		expect(() => settle(bodyOf("- AFK (*unsure*): x"), 1)).toThrow("settle it with --text");
		for (const text of ["", "a\nb"]) expect(() => settle(body, 1, { text })).toThrow("one nonempty line");
	});
});
