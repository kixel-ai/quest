import { expect, test } from "bun:test";
import { parse } from "../src/doc";
import { check, formatFinding } from "../src/rules";

const closes = "\n## Closes\n\n- [#1](https://github.com/o/r/issues/1)\n";

/** Findings on a tree of one epic and its child, with `## Closes` on the document at `owner`. */
function findings(owner: string, epic = "Epic") {
	const titles = {
		"quest/README.md": "Quests",
		"quest/m0/README.md": "M0",
		"quest/m0/epic/README.md": epic,
		"quest/m0/epic/one.md": "[S] One",
	};
	const docs = Object.entries(titles).map(([path, title]) =>
		parse(path, `# ${title}\n\n## Goal\n\nWork.\n${path === owner ? closes : ""}`),
	);
	return check(docs, (path) => path in titles).map(formatFinding);
}

test.each(["quest/README.md", "quest/m0/README.md", "quest/m0/epic/README.md"])(
	"rejects Closes on the unsized epic %s",
	(path) => {
		expect(findings(path)).toEqual([
			`${path}:7: '## Closes' on an unsized epic README.md never closes; keep it on a sized epic README.md or the final quest`,
		]);
	},
);

test("allows Closes on a sized epic README and on a quest", () => {
	expect(findings("quest/m0/epic/README.md", "[M] Epic")).toEqual([]);
	expect(findings("quest/m0/epic/one.md")).toEqual([]);
});
