import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { entries, has, parse, pending, SCHEDULED } from "../src/doc";
import { remove } from "../src/edit";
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
