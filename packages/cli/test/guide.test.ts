// `quest skill` and `quest guide`: what each prints.

import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initRepository, run, tempDir } from "./fixture";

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

test("planning skills include the checkout root's VISION.md while other skills omit it", async () => {
	const repo = initRepository();
	const sub = join(repo, "packages", "app");
	mkdirSync(sub, { recursive: true });
	writeFileSync(join(repo, "VISION.md"), "# Vision\r\n\r\nReplace HTTP with live subscriptions.\r\n");

	for (const name of ["plan", "brainstorm", "import"]) {
		const out = await run("--root", sub, "skill", name);
		expect(out.code, name).toBe(0);
		const visionAt = out.stdout.indexOf(
			"\n# Repository vision (VISION.md)\n\n# Vision\n\nReplace HTTP with live subscriptions.\n",
		);
		const guideAt = out.stdout.indexOf("\n# Quest guide\n");
		expect(visionAt, name).toBeGreaterThan(0);
		expect(guideAt, name).toBeGreaterThan(visionAt);
	}

	const start = await run("--root", repo, "skill", "start");
	expect(start.code).toBe(0);
	expect(start.stdout).not.toContain("Repository vision (VISION.md)");
	expect(start.stdout).not.toContain("Replace HTTP");
});

test("planning skills omit absent, blank, non-file, or escaping VISION.md and follow intra-repo symlinks", async () => {
	const absent = initRepository();
	expect((await run("--root", absent, "skill", "plan")).stdout).not.toContain("Repository vision (VISION.md)");

	const blank = initRepository();
	writeFileSync(join(blank, "VISION.md"), "   \n\t\n");
	expect((await run("--root", blank, "skill", "plan")).stdout).not.toContain("Repository vision (VISION.md)");

	const directory = initRepository();
	mkdirSync(join(directory, "VISION.md"));
	expect((await run("--root", directory, "skill", "plan")).stdout).not.toContain("Repository vision (VISION.md)");

	if (process.platform !== "win32") {
		const outside = tempDir();
		writeFileSync(join(outside, "secret.md"), "SECRET\n");
		const escaping = initRepository();
		symlinkSync(join(outside, "secret.md"), join(escaping, "VISION.md"));
		const escaped = await run("--root", escaping, "skill", "plan");
		expect(escaped.code).toBe(0);
		expect(escaped.stdout).not.toContain("SECRET");
		expect(escaped.stdout).not.toContain("Repository vision (VISION.md)");

		const inside = initRepository();
		mkdirSync(join(inside, "docs"));
		writeFileSync(join(inside, "docs", "VISION.md"), "Bold bet.\n");
		symlinkSync("docs/VISION.md", join(inside, "VISION.md"));
		const linked = await run("--root", inside, "skill", "plan");
		expect(linked.code).toBe(0);
		expect(linked.stdout).toContain("# Repository vision (VISION.md)\n\nBold bet.\n");
	}
});

test("guide prints the named sections in the guide's order", async () => {
	const out = await run("guide", "prompting", "FORMAT");
	expect(out.code).toBe(0);
	expect(out.stdout).toMatch(/^## Format\n[\s\S]*\n## Prompting\n/);
	expect(out.stdout).not.toContain("## Model");
});
