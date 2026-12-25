// `quest skill` and `quest guide`: what each prints.

import { expect, test } from "bun:test";
import { run } from "./fixture";

test("skill lists every skill", async () => {
	const out = await run("skill");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^afk - /m);
	expect(out.stdout).toMatch(/^start - /m);
});

test("skill prints what the skill builds on", async () => {
	const out = await run("skill", "plan");
	expect(out.code).toBe(0);
	expect(out.stdout).toContain("\n# The grill skill\n");
	expect(out.stdout).toContain("\n# Quest guide\n\n## Model\n");
});

test("guide prints the named sections in the guide's order", async () => {
	const out = await run("guide", "prompting", "FORMAT");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^## Format\n[\s\S]*\n## Prompting\n/);
	expect(out.stdout).not.toContain("## Model");
});
