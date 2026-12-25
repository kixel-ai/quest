import { describe, expect, test } from "bun:test";
import { afkUnsure } from "@kixel-ai/quest-core";

describe("afkUnsure", () => {
	const unsure = "- AFK (unsure): kept the cache — cheaper (alternatives: drop it)";

	test("counts each unsettled AFK (unsure) item in ## Decisions, loose about case and emphasis", () => {
		const body = [
			"Summary.",
			"",
			"## Decisions",
			"",
			unsure,
			"- AFK: renamed the flag — clearer (alternatives: keep it)",
			"* **AFK (unsure):** split the module",
			"  1. afk (Unsure): nested under another item",
			"- Agent: kept the old test",
			"",
			"## Follow-ups",
		].join("\n");
		expect(afkUnsure(body)).toBe(3);
	});

	test("skips items /quest-back rewrote to Maintainer:", () => {
		const settled = "## Decisions\n\n- Maintainer: kept the cache — cheaper (alternatives: drop it)\n";
		expect(afkUnsure(settled)).toBe(0);
		expect(afkUnsure(`${settled}${unsure}\n`)).toBe(1);
	});

	test("skips examples in code fences, lines outside ## Decisions, and continuation lines", () => {
		const body = [
			unsure,
			"",
			"## Waiting",
			"",
			unsure,
			"",
			"## Decisions",
			"",
			"```md",
			unsure,
			"```",
			"~~~",
			unsure,
			"~~~",
			"- Agent: wrapped onto a lazy line",
			"AFK (unsure): not an item of its own",
			"",
			"### Notes",
			"",
			"Prose mentioning AFK (unsure): is no item.",
			"",
			"## Plan",
			"",
			unsure,
		].join("\n");
		expect(afkUnsure(body)).toBe(0);
		expect(afkUnsure(body.replace("## Plan", "### Plan"))).toBe(1);
	});

	test("reads no ## Decisions heading inside a fence as the section", () => {
		expect(afkUnsure(`\`\`\`\n## Decisions\n\n${unsure}\n\`\`\`\n`)).toBe(0);
		expect(afkUnsure("No sections.")).toBe(0);
	});
});
