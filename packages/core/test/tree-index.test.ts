import { expect, test } from "bun:test";
import { ancestors, children, holds, isEpic, parse, treeIndex } from "../src/doc";
import { check } from "../src/rules";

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
		expect([...index.ancestors(doc.path)]).toEqual(ancestors(docs, doc.path));
		expect([...index.children(doc).map(({ path }) => path)]).toEqual(children(docs, doc));
		expect(index.isEpic(doc)).toBe(isEpic(docs, doc));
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

test("a 2,000-quest tree validates with one indexed graph build", () => {
	const docs = fixture(2_000);
	const started = performance.now();
	const findings = check(docs, () => true);
	const elapsed = performance.now() - started;
	console.log(`TreeIndex 2,000 quests: ${elapsed.toFixed(1)}ms, ${findings.length} findings`);
	expect(findings).toEqual([]);
	expect(elapsed).toBeLessThan(5_000);
});
