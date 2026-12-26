import { expect, test } from "bun:test";
import { holds, owner, parse, rooted, treeIndex } from "../src/doc";
import { remove } from "../src/edit";
import { parent } from "../src/path";
import { check } from "../src/rules";
import { gating, unblocked } from "../src/unblocked";

const ROOT = parse("quest/README.md", "# Quests\n\n## Goal\n\nRoot.\n");
const MILESTONE = parse("quest/m0/README.md", "# M0\n\n## Goal\n\nMilestone.\n");
const EPIC = parse("quest/m0/epic/README.md", "# Epic\n\n## Goal\n\nEpic.\n");

function fixture(count: number) {
	return [
		ROOT,
		MILESTONE,
		EPIC,
		...Array.from({ length: count }, (_, index) =>
			parse(`quest/m0/epic/q${index}.md`, `# [S] Quest ${index}\n\n## Goal\n\nWork.\n`),
		),
	];
}

test("TreeIndex preserves the document graph helpers", () => {
	const docs = fixture(40);
	const index = treeIndex(docs);
	for (const doc of docs) {
		const expectedAncestors =
			doc.path === ROOT.path
				? []
				: doc.path === MILESTONE.path
					? [ROOT.path]
					: doc.path === EPIC.path
						? [MILESTONE.path, ROOT.path]
						: [EPIC.path, MILESTONE.path, ROOT.path];
		expect([...index.ancestors(doc.path)].map(({ path }) => path)).toEqual(expectedAncestors);
		const expectedChildren =
			doc.path === ROOT.path
				? [MILESTONE.path]
				: doc.path === MILESTONE.path
					? [EPIC.path]
					: doc.path === EPIC.path
						? docs.slice(3).map(({ path }) => path)
						: [];
		expect([...index.children(doc)].map(({ path }) => path)).toEqual(expectedChildren);
		expect(index.isEpic(doc)).toBe(doc.path.endsWith("README.md"));
	}
	for (const doc of docs) {
		for (const other of docs) {
			const expected =
				doc.path.endsWith("/README.md") &&
				other.path !== doc.path &&
				other.path.startsWith(doc.path.slice(0, -"README.md".length));
			expect(holds(doc.path, other.path)).toBe(expected);
		}
	}
});

test("indexed edges agree with the reference path walk on required and waiting graphs", () => {
	const q0 = "# [S] Q0\n\n## Goal\n\nWork.\n\n## Waiting\n\n- Maintainer: pick.\n";
	const q1 = "# [S] Q1\n\n## Goal\n\nWork.\n\n## Required\n\n- [Q0](/quest/m0/epic/q0.md)\n";
	const docs = [...fixture(2).slice(0, 3), parse("quest/m0/epic/q0.md", q0), parse("quest/m0/epic/q1.md", q1)];
	const index = treeIndex(docs);
	const referenceAncestors = (path: string) =>
		docs.filter((doc) => holds(doc.path, path)).sort((a, b) => b.path.split("/").length - a.path.split("/").length);
	const referenceGates = (path: string) =>
		[docs.find((doc) => doc.path === path)!, ...referenceAncestors(path)].flatMap((doc) =>
			doc.entries
				.filter((entry) => entry.section === "Required" && entry.target !== null)
				.map((entry) => rooted(entry.target!))
				.filter((target): target is string => target !== null),
		);
	for (const doc of docs) {
		expect(index.ancestors(doc.path).map(({ path }) => path)).toEqual(
			referenceAncestors(doc.path).map(({ path }) => path),
		);
		expect(index.gates(doc)).toEqual(referenceGates(doc.path));
		const expectedChildren = doc.path.endsWith("/README.md")
			? docs
					.filter((child) => owner(child.path) === parent(doc.path))
					.sort((a, b) => a.path.localeCompare(b.path))
					.map(({ path }) => path)
			: [];
		expect(index.children(doc).map(({ path }) => path)).toEqual(expectedChildren);
	}
	expect(check(docs, () => true)).toEqual([]);
	expect(unblocked(docs, "2026-12-26")).toEqual([]);
	expect(gating(docs, "2026-12-26")).toEqual([{ path: "quest/m0/epic/q0.md", alone: 1, jointly: 0 }]);

	const texts = [
		...fixture(2)
			.slice(0, 3)
			.map(({ path }) => ({ path, text: "# Epic\n\n## Goal\n\nWork.\n" })),
		{ path: "quest/m0/epic/q0.md", text: q0 },
		{ path: "quest/m0/epic/q1.md", text: q1 },
	];
	const actual = remove(texts, (path) => path === "quest/m0/epic/q0.md");
	expect([...actual]).toEqual([["quest/m0/epic/q1.md", "# [S] Q1\n\n## Goal\n\nWork.\n"]]);
});

test("indexed validation still reports cycles and path collisions", () => {
	const docs = [
		...fixture(0),
		parse("quest/m0/epic/q.md", "# [S] Q\n\n## Goal\n\nWork.\n\n## Required\n\n- [R](/quest/m0/epic/r.md)\n"),
		parse("quest/m0/epic/r.md", "# [S] R\n\n## Goal\n\nWork.\n\n## Required\n\n- [Q](/quest/m0/epic/q.md)\n"),
		parse("quest/m0/epic/q/child.md", "# [S] Child\n\n## Goal\n\nWork.\n"),
	];
	const messages = check(docs, () => true).map(({ message }) => message);
	expect(messages.some((message) => message.startsWith("Required cycle:"))).toBe(true);
	expect(messages.some((message) => message.startsWith("quest path collides"))).toBe(true);
});

test("a 2,000-quest tree validates with one indexed graph build", () => {
	const docs = fixture(2_000);
	const started = performance.now();
	const findings = check(docs, () => true);
	const stalled = gating(docs, "9999-12-31");
	const elapsed = performance.now() - started;
	console.log(`TreeIndex 2,000 quests: ${elapsed.toFixed(1)}ms, ${findings.length} findings`);
	expect(findings).toEqual([]);
	expect(stalled).toEqual([]);
	expect(elapsed).toBeLessThan(1_000);
});
