import { expect, test } from "bun:test";
import { parse } from "../src/doc";
import { check, formatFinding } from "../src/rules";

const closes = "\n## Closes\n\n- [#1](https://github.com/o/r/issues/1)\n";

/** Findings on a tree of one epic and its child, with `## Closes` on the document at `owner`. */
function findings(owner: string, epic = "Epic", body = closes) {
	const titles = {
		"quest/README.md": "Quests",
		"quest/m0/README.md": "M0",
		"quest/m0/epic/README.md": epic,
		"quest/m0/epic/one.md": "[S] One",
	};
	const docs = Object.entries(titles).map(([path, title]) =>
		parse(path, `# ${title}\n\n## Goal\n\nWork.\n${path === owner ? body : ""}`),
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

const quest = "quest/m0/epic/one.md";
const validate = (body: string) => findings(quest, "Epic", body);

test.each(["Goal", "Waiting"])("rejects a repeated %s at the second heading", (section) => {
	const body = section === "Goal" ? "\n## Goal\n" : "\n## Waiting\n\n- Team: work.\n\n## Waiting\n\n- Team: finish.\n";
	expect(validate(body)).toEqual([
		`${quest}:${section === "Goal" ? 7 : 11}: duplicate '## ${section}'; merge its contents into the first`,
	]);
});

test.each([
	["Role", "code"],
	["Hosts", "linux"],
	["Waiting", "Team: check."],
	["Scheduled", "2030-01-01"],
	["Closes", "[#1](https://github.com/o/r/issues/1)"],
	["Related", "[details](https://example.com)"],
	["Required", "[external](https://example.com)"],
])("detects stray blocks beside a list in %s", (section, item) => {
	const body = `\n## ${section}\n\n- ${item}\n\nProse.\n\n~~~\ncode\n~~~\n\n### More\n`;
	expect(validate(body).filter((f) => f.includes("holds only a bullet list"))).toEqual(
		[11, 13, 17].map(
			(line) =>
				`${quest}:${line}: '## ${section}' holds only a bullet list; convert this block to a list item or move it to '## Plan'`,
		),
	);
});

test.each([
	"https://github.com/o/r/issues/1",
	"#1",
	"[PR](https://github.com/o/r/pull/1)",
	"see [issue](https://github.com/o/r/issues/1)",
])("rejects a Closes item without an opening issue link: %s", (item) => {
	expect(validate(`\n## Closes\n\n- ${item}\n`)).toEqual([
		expect.stringContaining("9: '## Closes' item must open with a linked GitHub issue URL"),
	]);
});

test("normalizes reference definitions and inline links when detecting repeated Closes entries", () => {
	const reference = "\n## Closes\n\n- [first][issue]\n\n[issue]: https://github.com/O/R/issues/001/#details\n";
	expect(validate(reference)).toEqual([]);
	expect(validate(`${reference}\n- [second](https://github.com/o/r/issues/1)\n`)).toEqual([
		`${quest}:13: '## Closes' lists o/r#1 twice; keep one entry`,
	]);
});
