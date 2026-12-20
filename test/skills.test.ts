// The bundled skills and the stubs this repository installs.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { SKILL_DIRS } from "../packages/core/src";
import { CONTEXT_LIMIT } from "../packages/cli/src/hooks";
import { CONTEXT_PACKS, contextPack, contextPacks } from "../packages/cli/src/context";
import { CONTEXT, GUIDE_SECTIONS, INLINE_LIMIT, SKILLS, guideSections, skill } from "../packages/cli/src/skills";

test.each(SKILLS.map((skill) => [skill.name, skill] as const))("%s frontmatter is complete", (_, skill) => {
	expect(skill.description).not.toBe("");
	// The stub copies the description as a plain YAML scalar, where ": " is invalid.
	expect(skill.description).not.toContain(": ");
	expect(skill.body.trim()).not.toBe("");
});

test("skills are sorted and unique", () => {
	const names = SKILLS.map((skill) => skill.name);
	expect(names).toEqual([...new Set(names)].sort());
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
	const dir = join(import.meta.dirname, "..", path);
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
	const plan = skill("plan")!;
	const text = skill("import")!.instructions;
	expect(text.startsWith(skill("import")!.body.trim())).toBe(true);
	// import builds on plan, which builds on the internal grill skill: each appears once, in that order.
	const planAt = text.indexOf(`# /quest-plan\n\n${plan.body.trim()}`);
	const grillAt = text.indexOf("# The grill skill\n\nInterview the user");
	expect(planAt).toBeGreaterThan(0);
	expect(grillAt).toBeGreaterThan(planAt);
	expect(text.split("# The grill skill").length).toBe(2);
	// The guide follows with every section any of them names, once and in the guide's order.
	const sections = [...new Set([...skill("import")!.guide, ...plan.guide, ...skill("merge")!.guide, "Questions"])];
	expect(text.endsWith(`# Quest guide\n\n${guideSections(sections)}\n`)).toBe(true);
	expect(text.split("\n## Questions\n").length).toBe(2);
});

test("import loops independently and keeps triage read-only for delegates", () => {
	const { body, instructions } = skill("import")!;
	expect(instructions).toContain("# /quest-merge");
	expect(body).toMatch(/read-only triage[^\n]*no edits or GitHub writes/i);
	expect(body).toContain("quest models M --role advice");
	expect(body).toContain("quest models <size> --role advice");
	expect(body).toContain("Stop when idle");
	expect(body).toContain("blank-line spacing");
	expect(body).toContain("selectable options");
	expect(body).toContain("Author unconfirmed");
	expect(skill("run")!.body).toContain("Never triage or list GitHub issues");
});

test("contributor takeover moves work to a writer PR only from the live cleared head", () => {
	for (const name of ["iterate", "review"]) {
		const { body, instructions } = skill(name)!;
		expect(body).toMatch(/takeover.*replacement PR/i);
		expect(instructions).toContain("Maintainer decision: takeover");
		expect(instructions).toMatch(/quest status <pr-url>.*security-pass clear.*exempt.*exact head and body/);
		expect(instructions).toMatch(/verified SHA.*writer-owned replacement PR.*commits and attribution/);
		expect(instructions).toContain("leave the original open with a comment linking the replacement");
		expect(instructions).toContain("Never push to the contributor's branch");
		expect(instructions).toContain("normal writer review");
	}
});

test("merge rules auto-merge clean PRs and settled plan/import/bot PRs with no fixed requeue cap", () => {
	const rules = guideSections(["Merge picks"]);
	expect(rules).toContain("unless `CONTRIBUTING.md` opts out");
	expect(rules).toContain("**Ask first**");
	expect(rules).toContain("security-pass exempt");
	expect(rules).toContain("No fixed round cap");
	expect(rules).not.toMatch(/two automated repair|two rounds per pick/i);
	expect(skill("afk")!.body).not.toMatch(/two rounds per pick/i);
	for (const name of ["run", "import"]) {
		expect(skill(name)!.instructions.split(rules)).toHaveLength(2);
		expect(skill(name)!.body).not.toContain("**Auto-merge**");
	}
	expect(skill("import")!.body).toContain("Apply Merge picks inline");
	expect(skill("afk")!.body).toContain("Non-bot external/non-writer PRs");
	expect(skill("run")!.body).toContain("routine `security-pass exempt` bot PRs");
});

test("implementation follow-ups go to issue triage", () => {
	expect(CONTEXT).toContain("never session tasks or (outside planning) quests");
	expect(guideSections(["Creation"])).toContain("as GitHub issues for `/quest-import` triage");
});

/** Claude Code inlines the stub's whole output: the composed skill, then the setup line it echoes. */
test.each(SKILLS.map((skill) => [skill.name, skill] as const))("%s fits inline in Claude Code", (_, skill) => {
	const echoed = /; echo "([^"]*)"`/.exec(skill.stubs[".claude/skills"])![1]!;
	expect(skill.instructions.length + echoed.length + 1).toBeLessThanOrEqual(INLINE_LIMIT);
});

test("reviewer-flagged decisions settle before holding auto-merge, reach the pick if unsettled, and never edit a contributor's body", () => {
	const run = skill("run")!.instructions;
	expect(run).toMatch(/On `decisions pending`: ask on non-writer\/bot PRs/);
	expect(guideSections(["Questions"])).toContain(
		"including reviewer-flagged ones (only unsettled choices hold auto-merge; settled `decisions pending` does not)",
	);
	const review = skill("review")!.body;
	expect(review).toMatch(
		/retain any takeover list and add each decision `quest review` flagged, with its seats, under `## Review` on a writer PR/,
	);
	expect(review).toMatch(/contributor PR, put them in the review comment or handoff summary/);
	expect(review).toMatch(/On takeover with live clearance[^.]*flagged decisions and their seats[^.]*replacement PR/);
	expect(guideSections(["Contributors"])).toContain("Carry flagged decisions and their seats into its `## Review`");
	// A pass whose list stayed in another checkout's state skips no round, so the pick can still ask each decision.
	expect(review).toMatch(
		/\*\*Review\*\*[^\n]*`decisions` is `clear` or you hold the flagged list[^\n]*skip to step 5/,
	);
	expect(review).toMatch(/\*\*Review\*\*[^\n]*with `decisions pending` and no list, run a round to list them again/);
});

test("a skill that builds on nothing prints only its own instructions and guide sections", () => {
	const start = skill("start")!;
	expect(start.skills).toEqual([]);
	expect(start.instructions).toBe(`${start.body.trim()}\n\n# Quest guide\n\n${guideSections(start.guide)}\n`);
});

/** Grill only composes into the skills that interview the user, so no stub or listing offers it alone. */
test("an internal skill composes into others but is neither installed nor listed", () => {
	expect(skill("grill")).toBeUndefined();
	expect(SKILLS.map((s) => s.name)).toEqual([
		"advice",
		"afk",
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
	for (const name of ["plan", "iterate", "run"]) expect(skill(name)!.instructions).toContain("# The grill skill\n\n");
});

test("the guide splits at its own headings, not the format example's", () => {
	expect(GUIDE_SECTIONS).toContain("Format");
	expect(GUIDE_SECTIONS).not.toContain("Goal");
	expect(guideSections(["format"])).toContain("## Goal\n\nThe observable outcome");
	expect(() => guideSections(["Nope"])).toThrow("no guide section named Nope");
});

/** The hook adds the rules to every session, and Claude Code shows only a preview of longer context. */
test("the rules every task loads fit in one hook's context", () => {
	expect(CONTEXT.length).toBeLessThanOrEqual(CONTEXT_LIMIT);
	for (const pack of CONTEXT_PACKS) {
		expect(pack.body.trim()).not.toBe("");
		expect(pack.body.length).toBeLessThanOrEqual(CONTEXT_LIMIT);
	}
	expect(contextPacks(["TS", "rust", "review"])).toContain("# Rust");
	expect(contextPacks(["TS", "rust", "review"])).toContain("# TypeScript");
	expect(contextPacks(["TS", "rust", "review"])).toContain("# Shared review rules");
	expect(() => contextPack("nope")).toThrow("no context pack named nope");
});

test("only blocked draft writers may retry a failed check hook", () => {
	const docs = readFileSync(join(import.meta.dirname, "../docs/context.md"), "utf8");
	expect(docs.startsWith(CONTEXT.trim())).toBe(true);
	const workspace = CONTEXT.split("## Workspace")[1]?.split("\n## ")[0] ?? "";
	expect(workspace).toMatch(/with unpushed or unfinished work.*commit WIP.*draft first/);
	expect(workspace).toMatch(
		/normal `git push` first.*Only .*pre-push checks, tests or lints.*QUEST_DRAFT_CHECKPOINT=1 git push/,
	);
	expect(workspace).toContain("never for secret, credential or policy failures");
	expect(workspace).toContain("never on ready PRs, `/quest-review` or `/quest-merge`");
	expect(workspace).toContain("stop without pushing (no `--no-verify`)");
	expect(workspace).toMatch(/## Waiting.*release any hold/);
	expect(workspace).toMatch(/next decide.*Ask first.*no unpushed or unfinished work.*ready/);
	for (const name of ["start", "iterate", "run"]) {
		expect(skill(name)!.body).toContain("Workspace checkpoint");
	}
	for (const name of ["review", "merge"]) {
		expect(skill(name)!.instructions).not.toContain("QUEST_DRAFT_CHECKPOINT");
	}
});

test("yolo filters before ranking and reserves only at dispatch", () => {
	const body = skill("yolo")!.body;
	expect(body).toMatch(
		/gate admit --probe.*models.*arch.*nix.*for OS constraints.*quota\.agy\.models\[<model>\].*quota\.agy.*remainingPercent > 0.*headroom.*backlog.*cpu\.pressure.*avg10.*avg60.*gate admit --try.*all compatible hosts.*ready: false.*reason: "load".*waiter/s,
	);
	expect(body).toContain("Neon");
	expect(body).toContain("`advice` quests");
	expect(body).toContain("/quest-review");
	expect(body).toContain("/quest-advice");
	expect(body).toContain("unknown");
	expect(body).toContain("1 active");
});

test("coordinators wait on queued PRs with quest wait --land before exiting", () => {
	for (const name of ["run", "finish", "import", "back"]) {
		expect(skill(name)!.body).toContain("quest wait --land");
	}
	expect(skill("finish")!.body).not.toContain("never the merge queue");
});

test("non-plan/non-import PR decisions auto-apply quest advise verdicts and ask only on drop", () => {
	expect(CONTEXT).toContain("Exception: in `/quest-run`");
	expect(guideSections(["Coordination"])).toContain("Advisor decision");
	expect(skill("run")!.body).toMatch(/quest advise[^\n]*auto-apply `revise`, `keep`, or `accept`/);
	expect(skill("run")!.body).toMatch(/Ask the user only on[^\n]*spend \.\.\. exceeded[^\n]*advisor `drop` verdicts/);
	expect(skill("review")!.body).toContain("At `next revise`");
	expect(skill("iterate")!.body).toContain("At `next revise`");
	expect(skill("advice")!.body).toContain("`drop`: stop and ask the user");
});

test("coordinators fall through per quest/PR after two consecutive capacity, 429, or disconnect failures", () => {
	const coord = guideSections(["Coordination"]);
	expect(coord).toMatch(
		/2 consecutive capacity\/429\/disconnect failures on one quest\/PR[^\n]*next runnable `quest models` entry for that quest\/PR/,
	);
	expect(coord).toContain("`--passed <entry>=limited`, no arm/cohort off `models[0]`");
	expect(skill("run")!.body).toContain("2 consecutive capacity/429/disconnect failures on that quest");
	expect(skill("run")!.body).toContain("Wait out rate/usage limits per Quests.");
	expect(skill("yolo")!.instructions).toContain("for that quest/PR");
});

test("spend cap overruns instruct investigating and explaining why via quest query on v_session_pulls", () => {
	expect(guideSections(["Questions"])).toMatch(
		/spend \.\.\. exceeded[^\n]*investigate and explain[^\n]*quest query[^\n]*v_session_pulls/,
	);
	expect(skill("run")!.body).toMatch(/`spend \.\.\. exceeded` \(investigate\/explain why first\)/);
	expect(skill("iterate")!.body).toMatch(
		/spend \.\.\. exceeded[^\n]*investigate why[^\n]*quest query[^\n]*v_session_pulls/,
	);
	expect(skill("afk")!.body).toMatch(/spend caps, investigate via `quest query` on `v_session_pulls`/);
});

test("coordinators own open writer PRs and avoid shared-worktree/narrow-runtimeMode/polling traps", () => {
	const coord = guideSections(["Coordination"]);
	expect(coord).toContain("omitting `runtimeMode`");
	expect(coord).toContain("spawn_agent");
	expect(coord).toContain("for the child to run, never the coordinator");
	const run = skill("run")!.body;
	expect(run).toContain("Own every open writer PR");
	expect(run).toContain("quest iterate --takeover");
	expect(run).toContain("never `expected`/unreported queue checks");
	expect(run).toContain("Never skip `starter-hold` on a draft your own delegate finished");
	expect(skill("iterate")!.body).toContain("--takeover");
});
