// Parking a quest: the text it leaves, which `quest check` must accept and `quest start` must read back.
import { expect, test } from "bun:test";
import { entries, parse } from "../src/doc";
import { type Parked, park, parkedAt } from "../src/parked";
import { handBackWaits, questItems } from "../src/pr-body";
import { waits } from "../src/waiting";

const SHA = "a".repeat(40);
const AT: Parked = { branch: "parked/m0/a", sha: SHA, pull: "https://github.com/o/r/pull/9" };
const LINE = `Parked: parked/m0/a @ ${SHA} (https://github.com/o/r/pull/9)`;
const parking = { parked: AT, waiting: [], scheduled: [], cleared: () => false };
const read = (text: string) => parse("quest/m0/a.md", text);

test("a quest without a Plan or waits gets each section where the guide puts it", () => {
	const text = "# [S] A\n\n## Goal\n\nWork.\n\n## Required\n\n- [B](/quest/m0/b.md) - first\n";
	const parked = park(text, { ...parking, waiting: ["- x: a\n  detail"], scheduled: ["- 2027-01-15 - then"] });
	expect(parked).toBe(
		`# [S] A\n\n## Goal\n\nWork.\n\n## Plan\n\n${LINE}\n\n## Waiting\n\n- x: a\n  detail\n\n## Scheduled\n\n- 2027-01-15 - then\n\n## Required\n\n- [B](/quest/m0/b.md) - first\n`,
	);
	expect(parkedAt(read(parked))).toEqual(AT);
});

test("parking again replaces the line and adds only new waits, dropping those cleared", () => {
	const text = `# [S] A\n\n## Goal\n\nWork.\n\n## Plan\n\n- Step.\n\nParked: parked/old/a @ ${"b".repeat(40)}\n\n## Waiting\n\n- x: old\n- Maintainer (action): plug it in\n`;
	const again = park(text, {
		...parking,
		waiting: ["- Maintainer (action): plug\n  it in", "- y: new"],
		cleared: (entry) => entry.text === "x: old",
	});
	expect(again).toBe(
		`# [S] A\n\n## Goal\n\nWork.\n\n## Plan\n\n- Step.\n\n${LINE}\n\n## Waiting\n\n- Maintainer (action): plug it in\n- y: new\n`,
	);
	expect(park(again, { ...parking, waiting: ["- y: new"] })).toBe(again);
	// The last item goes with its heading, which quest check rejects empty.
	expect(park(text, { ...parking, cleared: () => true, scheduled: ["- 2027-01-15"] })).not.toContain("## Waiting");
	// The quest holds one date, so the draft's replaces it.
	const dated = park(`${text}\n## Scheduled\n\n- 2027-01-15 - base\n`, { ...parking, scheduled: ["- 2027-02-01"] });
	expect(dated).toEndWith("\n\n## Scheduled\n\n- 2027-02-01\n");
	const crlf = park(text.replaceAll("\n", "\r\n"), parking);
	expect(crlf.replaceAll("\r\n", "")).not.toContain("\n");
});

test("only a Plan line written whole names parked work", () => {
	const plan = (line: string) => parkedAt(read(`# [S] A\n\n## Goal\n\n${LINE}\n\n## Plan\n\n${line}\n`));
	expect(plan("Step.")).toBeNull();
	expect(plan(`See ${LINE}`)).toBeNull();
	expect(plan(`\`\`\`\n${LINE.slice(0, -1)}\n\`\`\``)).toBeNull();
	expect(plan(`Parked: parked/m0/a @ ${SHA}`)).toEqual({ ...AT, pull: null });
});

test("a draft's waits become quest items that read the same, each with its party", () => {
	const body =
		"## Waiting\n\n* [ ] plug in the board\n* **Maintainer (PC)**: log in\n* moq-dev/moq: [a release](https://x.y)\n  then a bump\n- Maintainer: which?\n  - One (Recommended) - why\n  - Two - why not\n\n## Scheduled\n\n- 2027-01-15 - soak ends\n";
	const { items, problems } = questItems(body, "Waiting");
	expect(problems).toEqual([]);
	expect(items[0]).toBe("* Maintainer: plug in the board");
	const bare = (list: object[]) => list.map((wait) => ({ ...wait, line: 0 }));
	expect(bare(waits(read(`## Waiting\n\n${items.join("\n")}\n`)))).toEqual(bare(handBackWaits(body)));
	expect(questItems(body, "Scheduled")).toEqual({ items: ["- 2027-01-15 - soak ends"], problems: [] });
	expect(questItems("## Waiting\n\nPlug in\nthe board.\n", "Waiting").items).toEqual([
		"- Maintainer: Plug in the board.",
	]);
	expect(entries(read("## Waiting\n\n- Maintainer: Plug in the board.\n"), "Waiting")).toHaveLength(1);
});

test.each([
	["nothing", "## Waiting\n\n## Review\n"],
	["an empty item", "## Waiting\n\n-\n"],
	["an unknown qualifier", "## Waiting\n\n- Maintainer (local): x\n"],
	["a choice list with nothing recommended twice", "## Waiting\n\n- Maintainer: x\n  - A (Recommended)\n"],
])("a hand-back with %s is a problem to fix, never a guess", (_, body) => {
	expect(questItems(body, "Waiting").problems).not.toEqual([]);
});
