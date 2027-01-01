// `[settles <id>]` decides which plan PRs stop waiting for a person, so each rule here is that something settles nothing.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { afkUnsure, type DecisionItem, decisions, patchPrBody, type Settler } from "../src/pr-body";
import { type EnqueueFacts, evaluatePr, type QueueFacts, type TriageFacts } from "../src/pr-policy";

const HEAD = "a".repeat(40);
const bodyOf = (...entries: string[]) => `## Decisions\n\n${entries.join("\n")}\n`;
const idOf = (body: string, index = 1) => decisions(body)[index - 1]!.id;

const facts = (body: string, orchestrator: boolean, writer = true) => ({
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
	author: { login: "writer", access: writer ? "write" : "read" },
	viewer: { login: "writer", push: writer },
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
const codes = ({ blockers }: { blockers: readonly { code: string }[] }) => blockers.map(({ code }) => code);
const triage = (body: string, orchestrator: boolean, writer?: boolean) =>
	evaluatePr(facts(body, orchestrator, writer) as unknown as TriageFacts, "triage");
const enqueue = (body: string, orchestrator: boolean, writer?: boolean) =>
	evaluatePr({ ...facts(body, orchestrator, writer), files: [] } as unknown as EnqueueFacts, "cli_auto_enqueue");
const settle = (body: string, by: Settler, id: string | null, orchestrator = true, text: string | null = null) =>
	patchPrBody(body, [{ op: "settleDecision", id, by, text, orchestrator }]);

/** What `main` blocked on before settlements, written apart from the policy. */
const blocks = (by: DecisionItem["by"], orchestrator: boolean) =>
	by === "agent" || by === "afk" || by === "afk-unsure" || (by === "orchestrator" && !orchestrator);

const CHOICES = ["Agent", "AFK", "AFK (unsure)", "Orchestrator"] as const;
/** Ways to write a citation, and who it then speaks for. Only the first two are plain entries. */
const FORMS = {
	maintainer: (id: string) => `- Maintainer: [settles ${id}] confirmed`,
	orchestrator: (id: string) => `- Orchestrator: picked, [Settles: ${id}]`,
	agent: (id: string) => `- Agent: [settles ${id}] on my own`,
	afk: (id: string) => `- AFK: [settles ${id}]`,
	triage: (id: string) => `- Triage: [settles ${id}]`,
	advisor: (id: string) => `- Advisor: [settles ${id}]`,
	unlabeled: (id: string) => `- [settles ${id}]`,
	plural: (id: string) => `- Maintainers: [settles ${id}]`,
	possessive: (id: string) => `- Maintainer's reply is pending [settles ${id}]`,
	denied: (id: string) => `- Maintainer (not asked): [settles ${id}]`,
	checkbox: (id: string) => `- [ ] Maintainer: [settles ${id}]`,
	code: (id: string) => `- Maintainer: \`[settles ${id}]\` is the syntax`,
	struck: (id: string) => `- Maintainer: ~~[settles ${id}]~~ withdrawn`,
	struckEntry: (id: string) => `- ~~Maintainer: [settles ${id}]~~`,
	comment: (id: string) => `- Maintainer: no <!-- [settles ${id}] -->`,
	html: (id: string) => `- Maintainer: <del>[settles ${id}]</del>`,
	link: (id: string) => `- Maintainer: [[settles ${id}]](https://example.test)`,
	quote: (id: string) => `- Maintainer: no\n\n  > [settles ${id}]`,
	fence: (id: string) => `- Maintainer: no\n\n  \`\`\`\n  [settles ${id}]\n  \`\`\``,
	later: (id: string) => `- Maintainer: no\n\n  [settles ${id}]`,
	prefix: (id: string) => `- Maintainer: [settles ${id.slice(0, 8)}]`,
	copy: (id: string) => `- Maintainer: [settles ${id.slice(0, 32)}-9]`,
	junk: (id: string) => `- Maintainer: [settles ${id}, and the rest]`,
	prose: (id: string) => `- Maintainer: settles ${id}`,
} as const;
type Form = keyof typeof FORMS;

test("a plan lands exactly when an allowed entry cites each choice main blocks on, in any order", () => {
	const seen = { landed: 0, blocked: 0 };
	fc.assert(
		fc.property(
			fc.array(fc.record({ label: fc.constantFrom(...CHOICES), text: fc.constantFrom("x", "y", "z") }), {
				minLength: 1,
				maxLength: 4,
			}),
			fc.array(
				fc.record({
					target: fc.nat(3),
					form: fc.oneof(
						{ weight: 3, arbitrary: fc.constantFrom<Form>("maintainer", "orchestrator") },
						{ weight: 1, arbitrary: fc.constantFrom(...(Object.keys(FORMS) as Form[])) },
					),
				}),
				{ maxLength: 6 },
			),
			fc.boolean(),
			fc.boolean(),
			fc.array(fc.nat(1000), { minLength: 10, maxLength: 10 }),
			(choices, cites, orchestrator, writer, order) => {
				const written = choices.map(({ label, text }) => `- ${label}: ${text}`);
				const ids = decisions(bodyOf(...written)).map(({ id }) => id);
				expect(new Set(ids).size).toBe(ids.length);
				const entries = [...written, ...cites.map(({ target, form }) => FORMS[form](ids[target % ids.length]!))]
					.map((entry, at) => [order[at]!, entry] as const)
					.sort(([a], [b]) => a - b)
					.map(([, entry]) => entry);
				const body = bodyOf(...entries);
				const cited = (id: string, form: Form) =>
					cites.some((cite) => cite.form === form && ids[cite.target % ids.length] === id);
				// An entry that cites is itself a decision, so its own label can block too.
				const extra = cites.some(({ form }) => blocks(decisions(bodyOf(FORMS[form]("0")))[0]!.by, orchestrator));
				const open = choices.some(({ label }, at) => {
					const by = decisions(bodyOf(written[at]!))[0]!.by;
					if (!blocks(by, orchestrator)) return false;
					if (!writer) return true;
					if (cited(ids[at]!, "maintainer")) return false;
					return !(orchestrator && (label === "Agent" || label === "AFK") && cited(ids[at]!, "orchestrator"));
				});
				const expected = open || extra;
				expect(codes(enqueue(body, orchestrator, writer)).includes("unsettled_choices")).toBe(expected);
				if (writer) {
					expect(triage(body, orchestrator).action === "merge_candidate").toBe(!expected);
					expect(enqueue(body, orchestrator).action === "land").toBe(!expected);
				}
				seen[expected ? "blocked" : "landed"]++;
			},
		),
		{ seed: 7, numRuns: 3_000 },
	);
	expect(seen.landed).toBeGreaterThan(100);
	expect(seen.blocked).toBeGreaterThan(100);
});

test("only the two plain forms settle, and each malformed one leaves its choice blocking", () => {
	for (const form of Object.keys(FORMS) as Form[])
		for (const label of CHOICES) {
			const choice = `- ${label}: x`;
			const body = bodyOf(choice, FORMS[form](idOf(bodyOf(choice))));
			const settled = form === "maintainer";
			expect([form, label, afkUnsure(body)]).toEqual([form, label, label === "AFK (unsure)" && !settled ? 1 : 0]);
			expect([form, label, codes(enqueue(body, false)).includes("unsettled_choices")]).toEqual([form, label, !settled]);
		}
});

describe("a settlement holds only for what it cited", () => {
	const long = "- Agent: adopt [the option][o] as shown\n  ```ts\n  keep();\n  ```\n  - not the other";
	const definition = "\n[o]: https://example.test/a\n";
	const before = `${bodyOf(long)}${definition}`;
	const settled = settle(before, "maintainer", idOf(before));

	test("it lands as settled", () => {
		expect(enqueue(settled, true).action).toBe("land");
		expect(settled).toContain(long);
	});

	test.each([
		["its words", "adopt", "drop"],
		["its author", "- Agent:", "- AFK:"],
		["its code", "keep()", "remove()"],
		["a nested item", "not the other", "and the other"],
		["an added nested item", "  - not the other", "  - not the other\n  - and a third"],
		["a link's target", "example.test/a", "example.test/b"],
	])("editing %s blocks it again", (_, from, to) => {
		const edited = settled.replace(from, to);
		expect(edited).not.toBe(settled);
		expect(codes(enqueue(edited, true))).toEqual(["unsettled_choices"]);
	});

	test.each(["- Agent: later", "- AFK: later", long])("adding %j blocks it again, wherever it goes", (entry) => {
		expect(codes(enqueue(settled.replace("- Agent:", `${entry}\n- Agent:`), true))).toEqual(["unsettled_choices"]);
		expect(codes(enqueue(settled.replace(definition, `${entry}\n${definition}`), true))).toEqual(["unsettled_choices"]);
	});

	test("rewrapping or reordering it does not", () => {
		const body = bodyOf("- Agent: one two", "- Agent: three");
		const both = settle(settle(body, "orchestrator", idOf(body)), "orchestrator", idOf(body, 2));
		const moved = bodyOf(...both.split("\n").slice(2).filter(Boolean).reverse()).replace("one two", "one\n  two");
		expect(enqueue(both, true).action).toBe("land");
		expect(enqueue(moved, true).action).toBe("land");
	});
});

test("an ID is long enough that no author can write two decisions sharing one", () => {
	// Two texts share 32 bits after some 65,000 tries, so one could be settled and the other swapped in.
	expect(idOf(bodyOf("- Agent: x"))).toMatch(/^[0-9a-f]{32}$/);
});

test("an ID tells apart entries that use the same links in different places", () => {
	const links = "\n[a]: https://example.test/a\n[b]: https://example.test/b\n";
	const ids = ["[x][a] [y][b] [z][a]", "[x][a] [y][b] [z][b]", "[x][b] [y][a] [z][b]", "[x][a] [y][b]"].map((text) =>
		idOf(`${bodyOf(`- Agent: ${text}`)}${links}`),
	);
	expect(new Set(ids).size).toBe(ids.length);
});

test("a body repeating references to a long definition costs about what parsing it does", () => {
	// Anyone may open a PR, and servers read its body. Hashing the definition per reference took 20 seconds and 3 GB.
	const definition = `[a]: x "${"t".repeat(30_000)}"\n\n`;
	const nested = `${definition}${bodyOf(`- Agent: q\n  ${"- ".repeat(40)}${"[a] ".repeat(1_500)}`)}`;
	expect(decisions(nested)).toHaveLength(41);
});

test("identical entries each need their own settlement", () => {
	const body = bodyOf("- Agent: x", "- Agent:  x");
	const [first, second] = decisions(body).map(({ id }) => id);
	expect(second).toBe(`${first}-2`);
	const one = settle(body, "orchestrator", first!);
	expect(codes(enqueue(one, true))).toEqual(["unsettled_choices"]);
	expect(enqueue(settle(one, "orchestrator", second!), true).action).toBe("land");
});

test("settling an orchestrator's entry settles nothing that entry cited", () => {
	const agent = bodyOf("- Agent: x");
	const both = `${agent}- Orchestrator: [settles ${idOf(agent)}] fine\n`;
	expect(enqueue(both, true).action).toBe("land");
	const maintained = settle(both, "maintainer", idOf(both, 2), false);
	expect(codes(enqueue(maintained, false))).toEqual(["unsettled_choices"]);
	expect(enqueue(settle(maintained, "maintainer", idOf(agent), false), false).action).toBe("land");
});

test("an author who cannot push settles none of their own AFK (unsure) decisions, even under a person's pick", () => {
	const choice = bodyOf("- AFK (unsure): x");
	const body = `${choice}- Maintainer: [settles ${idOf(choice)}] confirmed\n`;
	expect([afkUnsure(body), afkUnsure(body, { trusted: false })]).toEqual([0, 1]);
	const verdicts = (trusted: boolean) => {
		const facts: QueueFacts = {
			body,
			title: "fix: x",
			afkUnsure: afkUnsure(body),
			trusted,
			picked: HEAD,
			head: HEAD,
			holds: [],
			starterHold: null,
			reviewDecision: null,
			signals: [],
			unreviewed: null,
			uncleared: null,
			decisions: "clear",
			askFirst: [],
			exempt: false,
			landPick: true,
			manualPick: true,
			orchestratorDecisions: false,
			agentRules: null,
			protectedPath: null,
			questDrop: null,
			destructiveMigration: null,
			repoDecisions: null,
		};
		return [evaluatePr(facts, "manual_land"), evaluatePr(facts, "auto_land"), evaluatePr(facts, "queue_tick")];
	};
	for (const verdict of verdicts(false)) expect(codes(verdict)).toEqual(["afk_unsure"]);
	for (const verdict of verdicts(true)) expect(codes(verdict)).toEqual([]);
});

test("whatever triage hands the orchestrator, the orchestrator can settle", () => {
	let decided = 0;
	fc.assert(
		fc.property(
			fc.array(fc.tuple(fc.constantFrom(...CHOICES, "Maintainer", "Advisor", "Nobody"), fc.constantFrom("x", "y")), {
				maxLength: 5,
			}),
			(choices) => {
				let body = bodyOf(...choices.map(([label, text]) => `- ${label}: ${text}`));
				const verdict = triage(body, true);
				if (verdict.action !== "decide") return;
				decided++;
				expect(codes(verdict)).toEqual(["unsettled_choices"]);
				for (const { by, id } of decisions(body))
					if (by === "agent" || by === "afk") body = settle(body, "orchestrator", id);
				expect(triage(body, true).action).toBe("merge_candidate");
			},
		),
		{ seed: 9, numRuns: 500 },
	);
	expect(decided).toBeGreaterThan(50);
});

describe("settleDecision", () => {
	const body = bodyOf("- Agent: a", "- AFK (unsure): b", "- Orchestrator: c", "- Triage: d", "- Agent: a");
	const [agent, unsure, orch, triaged, copy] = decisions(body).map(({ id }) => id) as [
		string,
		string,
		string,
		string,
		string,
	];

	test("appends one entry, keeping the rest, and repeats as nothing", () => {
		const once = settle(body, "orchestrator", agent);
		expect(once).toBe(`${body.trimEnd()}\n- Orchestrator: [settles ${agent}] confirmed\n`);
		expect(settle(once, "orchestrator", agent, true, "again")).toBe(once);
		const over = settle(once, "maintainer", agent, true, "mine");
		expect(over).toBe(`${once.trimEnd()}\n- Maintainer: [settles ${agent}] mine\n`);
		expect(settle(settle(body, "maintainer", agent), "orchestrator", agent)).toBe(settle(body, "maintainer", agent));
	});

	test("lists what is unsettled, by ID and author", () => {
		const listed = `${agent}: Agent: a\n${unsure}: AFK (unsure): b\n${copy}: Agent: a`;
		expect(() => settle(body, "maintainer", null)).toThrow(`name one decision to settle:\n${listed}`);
		expect(() => settle(body, "maintainer", null, false)).toThrow(`${orch}: Orchestrator: c`);
		expect(() => settle(body, "maintainer", "0".repeat(32))).toThrow(`no decision has the ID ${"0".repeat(32)}:`);
		expect(() => settle(bodyOf("- Maintainer: x"), "maintainer", null)).toThrow("no decision left to settle");
	});

	test("refuses an orchestrator what only the maintainer may settle, and a reason that settles more", () => {
		expect(() => settle(body, "orchestrator", unsure)).toThrow("only the maintainer");
		expect(() => settle(body, "orchestrator", orch)).toThrow("only the maintainer");
		expect(() => settle(body, "orchestrator", agent, false)).toThrow('does not set [repo] decisions = "orchestrator"');
		expect(() => settle(body, "maintainer", triaged)).toThrow("needs no settling");
		for (const text of [`[settles ${unsure}]`, "<!-- hidden -->"])
			expect(() => settle(body, "maintainer", agent, true, text)).toThrow("as written");
	});

	test("an AFK (unsure) entry a citation names can still be relabeled, for a body where none counts", () => {
		const cited = settle(body, "maintainer", unsure);
		const relabeled = patchPrBody(cited, [{ op: "settle", index: 2, text: null }]);
		expect([afkUnsure(cited, { trusted: false }), afkUnsure(relabeled, { trusted: false })]).toEqual([1, 0]);
	});

	test("relabeling an AFK (unsure) entry never carries a citation its author wrote", () => {
		const first = bodyOf("- Agent: x");
		const planted = `${first}- AFK (unsure): y [settles ${idOf(first)}]\n`;
		expect(() => patchPrBody(planted, [{ op: "settle", index: 2, text: null }])).toThrow("settle it with --text");
		const replaced = patchPrBody(planted, [{ op: "settle", index: 2, text: "y" }]);
		expect(codes(enqueue(replaced, true))).toEqual(["unsettled_choices"]);
	});
});
