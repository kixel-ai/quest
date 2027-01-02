// The bundled skills, context packs, char budgets, and the stubs this repository installs.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PREFIX, RETIRED_SKILLS, SKILL_DIRS } from "@kixel-ai/quest-core/init";
import { ACTIONS } from "../src/pr/next/action";
import { CONTEXT_PACKS, contextPack, contextPacks, NESTED_MAX_CHARS } from "../src/quest/context";
import { CONTEXT_LIMIT } from "../src/quest/hooks/shared";
import { CONTEXT, GUIDE_SECTIONS, guideSections, INLINE_LIMIT, SKILLS, skill, VISION } from "../src/quest/skills";

const ROOT = join(import.meta.dirname, "../../..");

test.each(SKILLS.map((skill) => [skill.name, skill] as const))("%s frontmatter is complete", (_, skill) => {
	expect(skill.description).not.toBe("");
	// The stub copies the description as a plain YAML scalar, where ": " is invalid.
	expect(skill.description).not.toContain(": ");
	expect(skill.body.trim()).not.toBe("");
});

// #3032 budgets roughly half the original 2.2 KB for the catalog shared by both harnesses.
test("installed skill names and descriptions fit the catalog budget", () => {
	const catalog = SKILLS.map((s) => /^name: .+\ndescription: .+\n/m.exec(s.stubs[".agents/skills"])![0]).join("");
	expect(Buffer.byteLength(catalog)).toBeLessThanOrEqual(1_150);
});

test("skills are sorted and unique", () => {
	const names = SKILLS.map((skill) => skill.name);
	expect(names).toEqual([...new Set(names)].sort());
});

test("retired skill names are prefixed, sorted, and disjoint from shipped skills", () => {
	const shipped = new Set(SKILLS.map((skill) => skill.installed));
	const retired = [...RETIRED_SKILLS];
	expect(retired.length).toBeGreaterThan(0);
	expect(retired).toEqual([...retired].sort());
	for (const name of retired) {
		expect(name.startsWith(PREFIX)).toBe(true);
		expect(shipped.has(name), `${name} is both shipped and in RETIRED_SKILLS`).toBe(false);
	}
});

/**
 * The contract is no longer a file an adopter has, and what a skill builds on
 * arrives with it, so a skill pointing at either sends the agent looking again.
 */
test.each(SKILLS.map((skill) => [skill.name, skill] as const))("%s loads nothing itself", (_, skill) => {
	expect(skill.body).not.toContain("AGENTS.md");
	expect(skill.body).not.toMatch(/`quest (guide|skill)\b/);
	expect(skill.body).not.toMatch(/`quest context`'s/);
});

/**
 * This repository installs the same stubs as everyone else, so a skill added or
 * renamed here without its stub fails rather than going unused.
 */
test.each(SKILL_DIRS)("the repository's %s stubs are current", (path) => {
	const dir = join(ROOT, path);
	expect(readdirSync(dir).sort()).toEqual(SKILLS.map((skill) => skill.installed));
	for (const skill of SKILLS) {
		expect(
			readFileSync(join(dir, skill.installed, "SKILL.md"), "utf8"),
			`${skill.name} stub is stale; regenerate it with \`quest init\``,
		).toBe(skill.stubs[path]);
	}
});

test("Claude Code's stub inlines the skill and pre-approves only its own call, in either shell", () => {
	const start = skill("start")!;
	expect(start.stubs[".claude/skills"]).toMatch(
		/^---\nname: quest-start\ndescription: [^\n]+\nallowed-tools: Bash\(quest skill start\) PowerShell\(quest skill start\)\n---\n\n!`quest skill start; echo "[^"`$]*SETUP\.md[^"`$]*"`\n$/,
	);
	expect(start.stubs[".agents/skills"]).toContain("Run `quest skill start` and follow its output.");
});

test("a skill prints its own instructions first, then what it builds on, each once", () => {
	const yolo = skill("yolo")!;
	const run = skill("run")!;
	const text = yolo.instructions;
	expect(text.startsWith(yolo.body.trim())).toBe(true);
	const runAt = text.indexOf(`# /quest-run\n\n${run.body.trim()}`);
	const grillAt = text.indexOf("# The grill skill\n\n");
	expect(runAt).toBeGreaterThan(0);
	expect(grillAt).toBeGreaterThan(runAt);
	expect(text.indexOf("# /quest-merge\n\n")).toBeGreaterThan(grillAt);
	expect(text.split("# The grill skill").length).toBe(2);
	const sections = [...new Set([...yolo.guide, ...run.guide, ...skill("merge")!.guide, "Questions"])];
	expect(text.endsWith(`# Quest guide\n\n${guideSections(sections)}\n`)).toBe(true);
	expect(text.split("\n## Questions\n").length).toBe(2);
});

test("coordinators cover every quest next action", () => {
	const run = skill("run")!.body;
	expect(run).toContain("`quest next --apply --json`");
	for (const action of ACTIONS) expect(run, `run.md says nothing of ${action}`).toContain(`\`${action}\``);
});

test("wind-down can continue a finished worker's starter hold even though a held wait has no route", () => {
	const finish = skill("finish")!.instructions;
	expect(finish).toContain("hold.starterHold");
	expect(finish).toContain("your own finished delegate");
	expect(finish).toContain("--takeover=starter");
	expect(finish).toContain("quest models <size> --pr <pr> --route");
});

/** Claude Code inlines the stub's whole output up to INLINE_LIMIT; half of it leaves a composed skill room to stay short. */
test.each(SKILLS.map((skill) => [skill.name, skill] as const))("%s fits tightly inline in Claude Code", (_, skill) => {
	const echoed = /; echo "([^"]*)"`/.exec(skill.stubs[".claude/skills"])![1]!;
	const rendered = skill.render(ROOT);
	if (skill.loadsVision) expect(rendered).toContain("# Repository vision (VISION.md)");
	const total = rendered.length + echoed.length + 1;
	expect(total).toBeLessThanOrEqual(INLINE_LIMIT / 2);
});

test("a skill that builds on nothing prints only its own instructions and guide sections", () => {
	const start = skill("start")!;
	expect(start.skills).toEqual([]);
	expect(start.instructions).toBe(`${start.body.trim()}\n\n# Quest guide\n\n${guideSections(start.guide)}\n`);
});

test("only planning skills load the shared and repository vision", () => {
	const loading = SKILLS.filter((s) => s.loadsVision).map((s) => s.name);
	expect(loading).toEqual(["audit", "brainstorm", "import", "plan"]);
});

/** The maintainer settles PR decisions (#2496), so an instruction to ask the advisor would name a missing command. */
test("no shipped text names the retired advisor", () => {
	const shipped = [
		["CONTEXT.md", CONTEXT],
		["VISION.md", VISION],
		["the guide", guideSections(GUIDE_SECTIONS)],
		...CONTEXT_PACKS.map((pack) => [pack.name, pack.body] as const),
		...SKILLS.map((skill) => [skill.name, skill.instructions] as const),
	] as const;
	for (const [name, text] of shipped)
		expect(text, name).not.toMatch(/quest[- ]advi[cs]e|advisor|next (decide|revise)|QUEST_AFK_UNLOCK|\bvango\b/i);
});

test("external issue work stays confined and waits for a maintainer", () => {
	const imported = skill("import")!.body;
	const review = skill("review")!.body;
	const afk = skill("afk")!.body;
	expect(imported).toContain("quest triage <issue-url...> --json");
	expect(imported).toContain("Never send external issue prose to an unsandboxed triage agent");
	expect(imported).toContain("never plain `Maintainer:` waits in quests");
	expect(review).toContain("never auto-post that prose to the contributor PR");
	expect(review).toContain("regardless of `securityPass`");
	expect(afk).toContain("Queue their `Plan` and `Fix` recommendations for `/quest-back`");
	expect(afk).toContain("instead of dispatching writers");
});

/** Grill only composes into the skills that interview the user, so no stub or listing offers it alone. */
test("an internal skill composes into others but is neither installed nor listed", () => {
	expect(skill("grill")).toBeUndefined();
	expect(SKILLS.map((s) => s.name)).toEqual([
		"afk",
		"audit",
		"back",
		"brainstorm",
		"finish",
		"import",
		"iterate",
		"merge",
		"plan",
		"review",
		"run",
		"start",
		"yolo",
	]);
	for (const name of ["import", "plan", "iterate", "run"])
		expect(skill(name)!.instructions).toContain("# The grill skill\n\n");
});

test("the guide splits at its own headings, not the format example's", () => {
	expect(GUIDE_SECTIONS).toContain("Format");
	expect(GUIDE_SECTIONS).toContain("Prompting");
	expect(GUIDE_SECTIONS).not.toContain("Goal");
	expect(guideSections(["format"])).toContain("## Goal\n");
	expect(() => guideSections(["Nope"])).toThrow("no guide section named Nope");
});

/** Always-loaded rules plus every primary language pack and a maxed nested index fit together in one hook. */
test("always-loaded context and all primary language packs stay under budget", () => {
	expect(CONTEXT.length).toBeLessThanOrEqual(2_350);
	const primary = CONTEXT_PACKS.filter((pack) => pack.manifests).map((pack) => pack.name);
	expect(primary).toEqual(["nix", "python", "rattle", "rust", "ts"]);
	const combined = CONTEXT.length + 1 + contextPacks(primary).length;
	expect(combined).toBeLessThanOrEqual(5_200);
	expect(combined + 1 + NESTED_MAX_CHARS).toBeLessThan(CONTEXT_LIMIT);
	for (const pack of CONTEXT_PACKS) {
		expect(pack.body.trim()).not.toBe("");
		expect(pack.body.length).toBeLessThanOrEqual(CONTEXT_LIMIT);
	}
	expect(contextPacks(["TS", "rattle", "rust", "review"])).toContain("# Rattle");
	expect(contextPacks(["TS", "rust", "review"])).toContain("# Rust");
	expect(contextPacks(["TS", "rust", "review"])).toContain("# TypeScript");
	expect(contextPacks(["TS", "rust", "review"])).toContain("# Shared review rules");
	expect(() => contextPack("nope")).toThrow("no context pack named nope");
	expect(() => contextPack("docs")).toThrow("no context pack named docs");
	expect(() => contextPack("shell")).toThrow("no context pack named shell");
});

/** The shared base vision stays short so planning skills leave room for a repository's VISION.md under INLINE_LIMIT. */
test("shared base vision stays under budget and fits in planning skills", () => {
	expect(VISION.trim()).not.toBe("");
	expect(VISION.length).toBeLessThanOrEqual(1_800);
	for (const s of SKILLS.filter((each) => each.loadsVision)) {
		const echoed = /; echo "([^"]*)"`/.exec(s.stubs[".claude/skills"])![1]!;
		const total = s.instructions.length + 2 + VISION.trim().length + echoed.length + 1;
		expect(total, s.name).toBeLessThanOrEqual(INLINE_LIMIT - 10_000);
	}
});
