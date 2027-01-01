import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { entries, has, parse, pending, SCHEDULED } from "../src/doc";
import { move, promote, remove, type Source } from "../src/edit";
import { check } from "../src/rules";
import { unblocked } from "../src/unblocked";

const questPath = (index: number) => `quest/m0/q${index}.md`;
const root = parse("quest/README.md", "# Quests\n\n## Goal\n\nRoot.\n");
const milestone = parse("quest/m0/README.md", "# M0\n\n## Goal\n\nMilestone.\n");

type Edge = readonly [number, number];

const graphArbitrary = fc.integer({ min: 1, max: 8 }).chain((size) =>
	fc
		.record({
			edges: fc.array(fc.tuple(fc.integer({ min: 0, max: size - 1 }), fc.integer({ min: 0, max: size - 1 })), {
				maxLength: size * size,
			}),
			missing: fc.array(fc.tuple(fc.integer({ min: 0, max: size - 1 }), fc.integer({ min: 0, max: 3 })), {
				maxLength: size,
			}),
		})
		.map(({ edges, missing }) => ({
			size,
			edges: [...new Set(edges.map(([from, to]) => `${from}:${to}`))].map(
				(edge) => edge.split(":").map(Number) as unknown as Edge,
			),
			missing: [...new Set(missing.map(([from, target]) => `${from}:${target}`))].map(
				(edge) => edge.split(":").map(Number) as unknown as Edge,
			),
		})),
);

function docsOf(size: number, edges: readonly Edge[], missing: readonly Edge[] = []) {
	const outgoing = new Map<number, number[]>();
	for (const [from, to] of edges) outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
	for (const [from, target] of missing) outgoing.set(from, [...(outgoing.get(from) ?? []), size + target]);
	return [
		root,
		milestone,
		...Array.from({ length: size }, (_, index) => {
			const required = outgoing.get(index) ?? [];
			const section = required.length
				? `\n## Required\n\n${required.map((target) => `- [q${target}](/${questPath(target)})`).join("\n")}\n`
				: "";
			return parse(questPath(index), `# [S] q${index}\n\n## Goal\n\nWork.\n${section}`);
		}),
	];
}

function hasCycle(size: number, edges: readonly Edge[]): boolean {
	const outgoing = Array.from({ length: size }, () => [] as number[]);
	for (const [from, to] of edges) outgoing[from]!.push(to);
	const state = Array<number>(size).fill(0);
	const visit = (node: number): boolean => {
		if (state[node] === 1) return true;
		if (state[node] === 2) return false;
		state[node] = 1;
		if (outgoing[node]!.some(visit)) return true;
		state[node] = 2;
		return false;
	};
	return Array.from({ length: size }, (_, node) => visit(node)).some(Boolean);
}

test("quest check reports dependency cycles exactly like an independent DFS oracle", () => {
	fc.assert(
		fc.property(graphArbitrary, ({ size, edges, missing }) => {
			const findings = check(docsOf(size, edges, missing), (path) => path.startsWith("quest/"));
			const reported = findings.some(({ message }) => message.startsWith("Required cycle:"));
			expect(reported).toBe(hasCycle(size, edges));
		}),
		{ seed: 0, numRuns: 500 },
	);
});

test("the cycle oracle includes epic containment edges", () => {
	fc.assert(
		fc.property(fc.boolean(), (containmentCycle) => {
			const epic = parse("quest/m0/epic/README.md", "# [M] Epic\n\n## Goal\n\nEpic.\n");
			const child = parse(
				"quest/m0/epic/child.md",
				`# [S] Child\n\n## Goal\n\nChild.\n${containmentCycle ? "\n## Required\n\n- [epic](/quest/m0/epic/README.md)\n" : ""}`,
			);
			const docs = [root, milestone, epic, child];
			const findings = check(docs, (path) => docs.some((doc) => doc.path === path));
			expect(findings.some(({ message }) => message.startsWith("Required cycle:"))).toBe(containmentCycle);
		}),
		{ seed: 7, numRuns: 100 },
	);
});

test("deleting a finished quest is idempotent and removes all list links to it", () => {
	fc.assert(
		fc.property(graphArbitrary, ({ size, edges }) => {
			const deleted = questPath(size - 1);
			const sources = docsOf(size, edges).map(({ path }) => ({
				path,
				text:
					path === "quest/README.md"
						? "# Quests\n\n## Goal\n\nRoot.\n"
						: path === "quest/m0/README.md"
							? "# M0\n\n## Goal\n\nMilestone.\n"
							: `# [S] ${path}\n\n## Goal\n\nWork.\n${
									(edges.filter(([from]) => questPath(from) === path) as Edge[]).length
										? `\n## Required\n\n${edges
												.filter(([from]) => questPath(from) === path)
												.map(([, to]) => `- [q${to}](/${questPath(to)})`)
												.join("\n")}\n`
										: ""
								}`,
			}));
			const once = remove(sources, (path) => path === deleted);
			const after = sources
				.map((source) => ({ path: source.path, text: once.get(source.path) ?? source.text }))
				.filter(({ path }) => path !== deleted);
			const twice = remove(after, (path) => path === deleted);
			expect(twice).toEqual(new Map());
			expect(after.every(({ text }) => !text.includes(`/${deleted}`))).toBe(true);
		}),
		{ seed: 2, numRuns: 300 },
	);
});

test("unblocked never emits a quest with a required, scheduled, or waiting gate", () => {
	const arbitrary = fc.integer({ min: 2, max: 7 }).chain((size) =>
		fc
			.record({
				edges: fc.array(fc.tuple(fc.integer({ min: 1, max: size - 1 }), fc.integer({ min: 0, max: size - 1 })), {
					maxLength: size * 2,
				}),
				waiting: fc.array(fc.boolean(), { minLength: size, maxLength: size }),
				scheduled: fc.array(fc.boolean(), { minLength: size, maxLength: size }),
			})
			.map(({ edges, waiting, scheduled }) => ({
				size,
				edges: [
					...new Set(edges.filter(([from, to]) => from !== to && to < from).map(([from, to]) => `${from}:${to}`)),
				].map((edge) => edge.split(":").map(Number) as unknown as [number, number]),
				waiting,
				scheduled,
			})),
	);
	fc.assert(
		fc.property(arbitrary, ({ size, edges, waiting, scheduled }) => {
			const outgoing = new Map<number, number[]>();
			for (const [from, to] of edges) outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
			const docs = [
				root,
				milestone,
				...Array.from({ length: size }, (_, index) => {
					const required = outgoing.get(index) ?? [];
					const sections = [
						required.length
							? `## Required\n\n${required.map((target) => `- [q${target}](/${questPath(target)})`).join("\n")}`
							: "",
						waiting[index] ? "## Waiting\n\n- Outside: wait for the condition\n" : "",
						scheduled[index] ? "## Scheduled\n\n- 2999-01-01\n" : "",
					]
						.filter(Boolean)
						.join("\n\n");
					return parse(questPath(index), `# [S] q${index}\n\n## Goal\n\nWork.\n\n${sections}`);
				}),
			];
			const byPath = new Map(docs.map((doc) => [doc.path, doc]));
			for (const path of unblocked(docs, "2026-12-30").map(({ path }) => path)) {
				const doc = byPath.get(path)!;
				expect(entries(doc, "Required")).toEqual([]);
				expect(has(doc, "Waiting")).toBe(false);
				expect(entries(doc, SCHEDULED).some((entry) => pending(entry, "2026-12-30"))).toBe(false);
			}
		}),
		{ seed: 3, numRuns: 300 },
	);
});

test("unblocked applies an epic's inherited gate to nested descendants", () => {
	const blocker = parse("quest/m0/blocker.md", "# [S] Blocker\n\n## Goal\n\nWork.\n");
	const epic = parse(
		"quest/m0/epic/README.md",
		"# [M] Epic\n\n## Goal\n\nEpic.\n\n## Required\n\n- [blocker](/quest/m0/blocker.md)\n",
	);
	const child = parse("quest/m0/epic/child.md", "# [S] Child\n\n## Goal\n\nChild.\n");
	expect(unblocked([root, milestone, blocker, epic, child], "2026-12-30")).toEqual([
		{ path: "quest/m0/blocker.md", dependents: 2 },
	]);
});

test("every generated dangling dependency is reported", () => {
	fc.assert(
		fc.property(graphArbitrary, ({ size, edges, missing }) => {
			const docs = docsOf(size, edges, missing);
			const messages = check(docs, (path) => docs.some((doc) => doc.path === path)).map(({ message }) => message);
			for (const [from, target] of missing) {
				expect(
					messages.some((message) =>
						message.includes(`requires /${questPath(size + target)}, which is not a quest document`),
					),
				).toBe(true);
				expect(from).toBeGreaterThanOrEqual(0);
			}
		}),
		{ seed: 4, numRuns: 500 },
	);
});

test("generated milestone inversions and nested epic containment are reported", () => {
	fc.assert(
		fc.property(fc.boolean(), fc.boolean(), (inversion, nested) => {
			const epic = nested ? parse("quest/m0/epic/README.md", "# [M] Epic\n\n## Goal\n\nEpic.\n") : null;
			const child = nested
				? parse(
						"quest/m0/epic/child.md",
						`# [S] Child\n\n## Goal\n\nChild.\n${inversion ? "\n## Required\n\n- [later](/quest/m1/later.md)\n" : ""}`,
					)
				: null;
			const early = inversion
				? parse(
						"quest/m0/early.md",
						"# [S] Early\n\n## Goal\n\nWork.\n\n## Required\n\n- [later](/quest/m1/later.md)\n",
					)
				: null;
			const docs = [
				root,
				milestone,
				...(inversion ? [parse("quest/m1/README.md", "# M1\n\n## Goal\n\nMilestone.\n")] : []),
				...(inversion ? [parse("quest/m1/later.md", "# [S] Later\n\n## Goal\n\nWork.\n")] : []),
				...(early ? [early] : []),
				...(epic ? [epic] : []),
				...(child ? [child] : []),
			];
			const messages = check(docs, (path) => docs.some((doc) => doc.path === path)).map(({ message }) => message);
			const expected = inversion
				? new Set(["quest/m0/early.md", ...(nested ? ["quest/m0/epic/child.md"] : [])])
				: new Set<string>();
			const actual = new Set(
				docs
					.filter(
						(doc) =>
							expected.has(doc.path) &&
							messages.some((message) => message.includes(`in milestone m0`) && message.includes(doc.path)),
					)
					.map((doc) => doc.path),
			);
			expect(actual).toEqual(expected);
		}),
		{ seed: 8, numRuns: 200 },
	);
});

const DONE = "quest/m0/done.md";
const KEPT = "quest/m0/kept.md";
const NAMES = ["Required", "Related"] as const;

/** A top-level list entry, and whether deleting `DONE` removes it. Labels hold what a naive scan trips on. */
const entryArbitrary = fc.constantFrom(
	{ text: `- [done](/${DONE})`, done: true },
	{ text: "- [done][done]", done: true },
	{ text: "- **[done][a\\]: b]** - why", done: true },
	{ text: `- [kept](/${KEPT})`, done: false },
	{ text: "- [kept][kept]", done: false },
	{ text: `- [kept](/${KEPT}) - why\n\n  > ## Plan\n  >\n  > quoted`, done: false },
	{ text: `- [kept](/${KEPT})\n\n  # Nested title\n\n  - nested [kept][kept]`, done: false },
);

/** Top-level prose that opens no section, for `## Plan`. */
const proseArbitrary = fc.constantFrom(
	"Plain text.",
	"> ## Unknown\n>\n> - [kept][kept]",
	"> # Quoted title",
	"- item\n\n  ## Inner\n\n  text",
	"- item\n  # Inner title",
	"1. one\n\n   > ## Deep\n\n2. two [kept][kept]",
	"```\n## Required\n\n- [done](/quest/m0/done.md)\n```",
	"<!--\n## Required\n-->",
	"### Detail",
);

const docArbitrary = fc.record({
	prose: fc.array(proseArbitrary, { maxLength: 4 }),
	sections: fc.array(
		fc.record({
			depth: fc.integer({ min: 2, max: 5 }),
			entries: fc.uniqueArray(entryArbitrary, { minLength: 1, maxLength: 4 }),
		}),
		{ maxLength: 2 },
	),
	loose: fc.boolean(),
	tight: fc.boolean(),
	definitionsInside: fc.boolean(),
	appendix: fc.boolean(),
	crlf: fc.boolean(),
	newline: fc.boolean(),
});

const DEFINITIONS = [`[done]: /${DONE}`, `[a\\]: b]: /${DONE}`, `[kept]: /${KEPT} "why"`];

function adversarial(shape: typeof docArbitrary extends fc.Arbitrary<infer T> ? T : never): string {
	const gap = shape.tight ? "\n" : "\n\n";
	const blocks = ["# [S] One", "## Goal\n\nWork.", "## Plan", ...shape.prose];
	shape.sections.forEach(({ depth, entries }, index) => {
		blocks.push(
			[`${"#".repeat(depth)} ${NAMES[index]}`, entries.map(({ text }) => text).join(shape.loose ? "\n\n" : "\n")].join(
				gap,
			),
		);
		// A definition cannot interrupt a list item's paragraph, so it always follows a blank line.
		if (index === 0 && shape.definitionsInside) blocks.push(DEFINITIONS.join("\n"));
	});
	if (shape.appendix) blocks.push("# Appendix");
	if (shape.sections.length === 0 || !shape.definitionsInside) blocks.push(DEFINITIONS.join("\n"));
	const text = blocks.join("\n\n") + (shape.newline ? "\n" : "");
	return shape.crlf ? text.replaceAll("\n", "\r\n") : text;
}

const quest = (path: string): Source => ({ path, text: `# [S] ${path}\n\n## Goal\n\nWork.\n` });
const tree = (text: string): Source[] => [
	{ path: "quest/README.md", text: "# Quests\n\n## Goal\n\nRoot.\n" },
	{ path: "quest/m0/README.md", text: "# M0\n\n## Goal\n\nMilestone.\n" },
	quest(KEPT),
	{ path: "quest/m0/one.md", text },
];
const applied = (sources: Source[], texts: Map<string, string>) =>
	sources.map(({ path, text }) => ({ path, text: texts.get(path) ?? text }));
const messages = (sources: Source[]) =>
	check(
		sources.map(({ path, text }) => parse(path, text)),
		(path) => path === DONE || sources.some((source) => source.path === path),
	).map(({ message }) => message);

test("only top-level blocks give an adversarial document its structure", () => {
	fc.assert(
		fc.property(docArbitrary, (shape) => {
			const doc = parse("quest/m0/one.md", adversarial(shape));
			expect(doc.title?.text).toBe("[S] One");
			const named = shape.sections.map(({ depth }, index) => ({ depth, text: NAMES[index] }));
			expect(doc.headings.map(({ text }) => text)).toEqual([
				"Goal",
				"Plan",
				...named.filter(({ depth }) => depth === 2).map(({ text }) => text),
			]);
			expect(doc.headings.every(({ literal, nested }) => literal && !nested)).toBe(true);
			named.forEach(({ depth, text }, index) => {
				if (depth !== 2) return;
				const own = shape.sections.slice(index).findIndex((section, at) => at > 0 && section.depth === 2);
				const held = shape.sections.slice(index, own < 0 ? undefined : index + own).flatMap(({ entries }) => entries);
				expect(entries(doc, text).map(({ target }) => target)).toEqual(
					held.map(({ done }) => `/${done ? DONE : KEPT}`),
				);
			});
		}),
		{ seed: 11, numRuns: 500 },
	);
});

test("removing and promoting in adversarial documents is idempotent and adds no finding", () => {
	fc.assert(
		fc.property(docArbitrary, (shape) => {
			const before = tree(adversarial(shape));
			const known = new Set(messages(before));
			const gone = (path: string) => path === DONE;
			const removed = applied(before, remove(before, gone));
			expect(remove(removed, gone)).toEqual(new Map());
			const promoted = applied(before, promote(before));
			expect(promote(promoted)).toEqual(new Map());
			// Promotion reveals what its section already got wrong, so that is judged against the document written at `## `.
			const level = { ...shape, sections: shape.sections.map((section) => ({ ...section, depth: 2 })) };
			const revealed = new Set([...known, ...messages(tree(adversarial(level)))]);
			const fixed = applied(promoted, remove(promoted, gone));
			expect(messages(fixed).filter((message) => !revealed.has(message))).toEqual([]);

			const doc = parse("quest/m0/one.md", removed.at(-1)!.text);
			expect(doc.links.filter(({ target }) => target === `/${DONE}`)).toEqual([]);
			expect(messages(removed).filter((message) => !known.has(message))).toEqual([]);
			// Every link the removal kept still resolves, so no definition was cut or swallowed.
			const keptLinks = (text: string) =>
				parse("quest/m0/one.md", text).links.filter(({ target }) => target === `/${KEPT}`).length;
			expect(keptLinks(removed.at(-1)!.text)).toBe(keptLinks(before.at(-1)!.text));
			if (shape.crlf) expect(removed.at(-1)!.text.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
		}),
		{ seed: 12, numRuns: 200 },
	);
});

test("moving a quest and moving it back restores every adversarial document", () => {
	fc.assert(
		fc.property(docArbitrary, (shape) => {
			const before = tree(adversarial(shape));
			const there = [
				{ from: DONE, to: "quest/m0/a (b).md" },
				{ from: KEPT, to: "quest/m0/deep/kept.md" },
			];
			const back = there.map(({ from, to }) => ({ from: to, to: from }));
			const moved = move(before, there);
			expect(moved.missed).toEqual([]);
			const during = before.map(({ path, text }) => {
				const to = there.find(({ from }) => from === path)?.to ?? path;
				return { path: to, text: moved.texts.get(to) ?? text };
			});
			const targets = (text: string) => parse("quest/m0/one.md", text).links.map(({ target }) => target);
			expect(targets(during.at(-1)!.text)).toEqual(
				targets(before.at(-1)!.text).map((target) =>
					target === `/${DONE}` ? "/quest/m0/a%20%28b%29.md" : "/quest/m0/deep/kept.md",
				),
			);
			const restored = move(during, back);
			expect(restored.missed).toEqual([]);
			const after = during.map(({ path, text }) => {
				const to = back.find(({ from }) => from === path)?.to ?? path;
				return { path: to, text: restored.texts.get(to) ?? text };
			});
			expect(after).toEqual(before);
		}),
		{ seed: 13, numRuns: 200 },
	);
});

const edited = (text: string, edit: (sources: Source[]) => Map<string, string>) =>
	edit([{ path: "quest/m0/one.md", text }]).get("quest/m0/one.md") ?? text;
const unlinkDone = (sources: Source[]) => remove(sources, (path) => path === DONE);

test("a definition outlives its emptied section without joining the text above", () => {
	expect(
		edited(`Work.\n## Required\n[done]: /${DONE}\n[kept]: /${KEPT}\n- [done]\n\n## Plan\n\n[kept]\n`, unlinkDone),
	).toBe(`Work.\n\n[done]: /${DONE}\n[kept]: /${KEPT}\n\n## Plan\n\n[kept]\n`);
});

test("removal counts a bare carriage return as the line ending Markdown does", () => {
	expect(edited(`Old\rmac\n\n## Related\n\n- [done](/${DONE})\n- [kept](/${KEPT})\n`, unlinkDone)).toBe(
		`Old\rmac\n\n## Related\n\n- [kept](/${KEPT})\n`,
	);
});

test("an emptied section goes even when it held only other headings or another emptied section", () => {
	const head = "## Goal\n\nWork.\n";
	const required = (rest: string) => `${head}\n## Required\n\n- [done](/${DONE})\n${rest}`;
	expect(edited(required(`\n### Required\n\n- [done](/${DONE})\n`), unlinkDone)).toBe(head);
	expect(edited(required("\n### Notes\n"), unlinkDone)).toBe(`${head}\n### Notes\n`);
	expect(edited(required("\nSome prose.\n"), unlinkDone)).toBe(`${head}\n## Required\n\nSome prose.\n`);
});

test("promotion reaches every consecutive heading and keeps one of each name", () => {
	const body = (marks: string) => `${marks} Required\n\n- a\n\n${marks} Related\n\n- b\n\n${marks} Closes\n\n- c\n`;
	expect(edited(body("###"), promote)).toBe(body("##"));
	expect(edited("### Required\n\n- a\n\n## Plan\n\n### Required\n\n- b\n", promote)).toBe(
		"## Required\n\n- a\n\n## Plan\n\n### Required\n\n- b\n",
	);
});

test("a section name nested in a quote or list item is reported, not read", () => {
	for (const nested of ["> ## Required\n>\n> - [kept](/quest/m0/kept.md)", "- item\n\n  ## Required"]) {
		const found = messages(tree(`# [S] One\n\n## Goal\n\nWork.\n\n${nested}\n`));
		expect(found).toEqual([
			"'Required' inside a quote or list item opens no section; write it as a top-level '## Required' or rename it",
		]);
	}
});
