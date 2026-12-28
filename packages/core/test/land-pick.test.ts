// The comment that picks one head to land: exactly its first line, and what a command line may type of it.
import { expect, test } from "bun:test";
import { LAND_PICK, landPickComment, typesLandDecision, typesLandPick } from "../src/land-pick";

const HEAD = "a1".repeat(20);

test("the comment quest pr land writes picks its head", () => {
	const body = landPickComment(HEAD, "Picked with `quest pr land`, although it is breaking.");
	expect(LAND_PICK.exec(body)?.slice(1)).toEqual([undefined, HEAD]);
	expect(typesLandPick(body)).toBe(true);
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

test("a typed pick is one before the shell fills in its SHA", () => {
	for (const target of [HEAD, HEAD.slice(0, 7), "$(git rev-parse HEAD)", "`git rev-parse HEAD`", "$SHA", "%SHA%"])
		for (const form of ["land", "land unreviewed"]) {
			expect([target, typesLandPick(`Maintainer decision: ${form} ${target}`)]).toEqual([target, true]);
			expect([target, typesLandDecision(`${form} ${target}`)]).toEqual([target, true]);
		}
	for (const text of ["land it after the release", "keep the flag", "landing waits"]) {
		expect(typesLandPick(`Maintainer decision: ${text}`)).toBe(false);
		expect(typesLandDecision(text)).toBe(false);
	}
});
