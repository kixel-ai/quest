// The comment that picks one head to land: exactly its first line, and what a command line may type of it.
import { expect, test } from "bun:test";
import { LAND_PICK, landPickComment } from "../src/land-pick";

const HEAD = "a1".repeat(20);

test("the comment quest pr land writes picks its head", () => {
	const body = landPickComment(HEAD, "Picked with `quest pr land --pick`, although it is breaking.");
	expect(LAND_PICK.exec(body)?.slice(1)).toEqual([undefined, HEAD]);
});

test.each<[string, "" | "unreviewed" | null]>([
	[`Maintainer decision: land ${HEAD}`, ""],
	[`**Maintainer decision:** land ${HEAD}\r\n\r\nIt is fine.`, ""],
	[`Maintainer decision: land unreviewed ${HEAD}`, "unreviewed"],
	[`maintainer decision land ${HEAD.toUpperCase()}`, ""],
	// Anything else on the line is another decision, which holds the PR as every other one does.
	[`Maintainer decision: land ${HEAD} once the flag is renamed`, null],
	[`Maintainer decision: do not land ${HEAD}`, null],
	[`Maintainer decision: land ${HEAD.slice(0, 12)}`, null],
	[`Maintainer decision: land ${HEAD}0`, null],
	["Maintainer decision: rename the flag before landing", null],
	[`I read "Maintainer decision: land ${HEAD}"`, null],
	[`> Maintainer decision: land ${HEAD}`, null],
	[`    Maintainer decision: land ${HEAD}`, null],
	[`Thanks.\n\nMaintainer decision: land ${HEAD}`, null],
])("%j", (body, form) => {
	const found = LAND_PICK.exec(body);
	expect(found && (found[1] ?? "").trim()).toBe(form);
	if (form !== null) expect(found![2]!.toLowerCase()).toBe(HEAD);
});
