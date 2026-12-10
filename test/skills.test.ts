// The bundled skills and the stubs this repository installs.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { SKILL_DIRS } from "../packages/core/src/core";
import { CONTEXT_LIMIT } from "../packages/cli/src/hooks";
import { CONTEXT_PACKS, contextPack, contextPacks } from "../packages/cli/src/context";
import { reportPrompt } from "../packages/cli/src/review";
import { CONTEXT, GUIDE, GUIDE_SECTIONS, INLINE_LIMIT, SKILLS, guideSections, skill } from "../packages/cli/src/skills";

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
	const sections = [...new Set([...skill("import")!.guide, ...plan.guide, "Questions"])];
	expect(text.endsWith(`# Quest guide\n\n${guideSections(sections)}\n`)).toBe(true);
	expect(text.split("\n## Questions\n").length).toBe(2);
});

/** Claude Code inlines the stub's whole output: the composed skill, then the setup line it echoes. */
test.each(SKILLS.map((skill) => [skill.name, skill] as const))("%s fits inline in Claude Code", (_, skill) => {
	const echoed = /; echo "([^"]*)"`/.exec(skill.stubs[".claude/skills"])![1]!;
	expect(skill.instructions.length + echoed.length + 1).toBeLessThanOrEqual(INLINE_LIMIT);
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

/** Away, the session queues every prompt (decisions, accepts, and prompted PR picks) while continuing non-prompted work. */
test("afk queues every user prompt and takes no decision or accept of its own", () => {
	const afk = skill("afk")!;
	expect(afk.body).not.toMatch(/afk merge|`merge`|take your recommendation|recommended answers/);
	expect(afk.description).not.toContain("afk merge");
	expect(afk.body).toMatch(/Queue every prompt that would ask the user/);
	expect(afk.body).toMatch(/Any decision \(consequential or minor\) or `--accept`/);
	expect(afk.body).toMatch(/stop at `next decide`/);
	expect(afk.body).not.toMatch(/apply no advice/);
	expect(afk.body).toMatch(/continuing a `\/quest-run` the user started/);
	expect(afk.body).toMatch(/started `\/quest-run` from an idle session/);
});

/** Winding down drains what runs and plans nothing new; run triages untagged issues for maintainers and skips import and merge without write access. */
test("finish starts no quests or triage, and run gates import and merge on write access", () => {
	const finish = skill("finish")!;
	expect(finish.skills).toEqual(["run"]);
	expect(finish.body).toMatch(/dispatch no `\/quest-start`/);
	expect(finish.body).toMatch(/start no new issue triage or `\/quest-import`/);
	expect(finish.body).toMatch(/stop no running agents/);
	const run = skill("run")!.body;
	expect(run).toContain('`"finish up"` (run `/quest-finish`)');
	expect(run).toMatch(/filters\/orders only which quests start/);
	expect(run).toMatch(/Without write access, skip `## Issues`.*`\/quest-merge`/);
	expect(run).toMatch(/`quest models M --role advice`.*`isolation: "worktree"`/);
	expect(run).toMatch(/If none exist, spawn nothing/);
	expect(run).toMatch(/one self-contained question per issue.*batched into multi-question calls/);
	expect(run).toMatch(/return each author.s status/);
	expect(run).toMatch(
		/`External issue` \/ `Author unconfirmed`.*own single-issue call, never batched with maintainer or agent issues/,
	);
	expect(run).toMatch(/Settle internal issues without asking unless the report names an open consequential decision/);
	expect(run).toMatch(
		/only when the maintainer explicitly picked every keeper in it.*otherwise, and for every `Fix` PR, use the normal pick prompt/,
	);
	expect(run).toMatch(/\*\*Auto-merge\*\*.*re-verify every new head, checking both sides of every rename/);
	expect(run).toMatch(/\*\*Ask first\*\*/);
	expect(run).toMatch(/`RISK\.md`, `CODEOWNERS`, `docs\/CODEOWNERS`, `\.github\/`/);
	expect(run).toMatch(/standalone `quest-plan\/\*` PR/);
	expect(run).toMatch(/untagged issues still open.*recommending `\/quest-import`/);
	for (const body of [finish.body, run]) expect(body).not.toMatch(/`\/quest-plan` unowned follow-ups/);
	const merge = skill("merge")!.body;
	expect(merge).toMatch(/Requires write access to the PR's base repository/);
	expect(merge).toMatch(/skip re-review on a `low` or `medium` writer PR/);
	const review = skill("review")!.body;
	expect(review).toMatch(/disable auto-merge if enabled before pushing/);
	expect(review).toMatch(/`low`\/`medium` writer PR.*matching the base's current `RISK\.md`.*skip the review round/);
	expect(review).toMatch(
		/`high` writer PR with only such commits, push and run `quest review --carry <passed-sha> --reason <what changed> --base <remote>\/<base>`.*falling back to a normal round if it refuses/,
	);
	expect(review).toMatch(
		/lack write access to the base repository.*hand it off as waiting without offering `\/quest-merge`/,
	);
});

test("consequential decisions block, and pick prompts show summary, rounds, and scores without Agent: entries", () => {
	expect(CONTEXT).toMatch(/consequential, and yours to ask, never to take/);
	expect(CONTEXT).toMatch(/Minor local choices need no ask, with no count cap/);
	expect(GUIDE).not.toContain("even if you made choices without asking");
	expect(GUIDE).toMatch(
		/Each consequential decision `quest context` names is asked or, when you cannot prompt, left under `## Waiting`/,
	);
	expect(GUIDE).toMatch(/full PR URL, risk tier, review rounds, each reviewer's score, and a short summary/);
	expect(GUIDE).toMatch(/Omit minor `Agent:` entries from PR `## Decisions`/);
	expect(GUIDE).toMatch(/settle a PR decision, also offer `\/quest-advice`/);
});

/** In-repo follow-ups land as quests in the finding PR, vetted by review, with prompts only for real decisions. */
test("follow-ups become in-PR quests, review gates their value, and nobody asks keep/drop", () => {
	expect(CONTEXT).toMatch(/Add each in-repo one as a quest in the PR that finds it/);
	expect(CONTEXT).toMatch(/file cross-repo ones as GitHub issues/);
	expect(CONTEXT).not.toMatch(/File follow-ups as GitHub issues/);
	expect(GUIDE).toMatch(/follow-up as a quest in the same PR, in the default milestone without asking/);
	expect(GUIDE).toMatch(/blocks only that quest, not the PR/);
	expect(GUIDE).toMatch(/never prompt over a milestone alone or whether to keep each follow-up quest/);
	const review = readFileSync(join(import.meta.dirname, "../assets/REVIEW.md"), "utf8");
	expect(review).toMatch(/\*\*Quest value\*\*: a quest the PR adds/);
});

test("questions and grill give each item its own question and batch independent questions into multi-question calls", () => {
	expect(GUIDE).toMatch(/Give each issue, PR, wait, or independent decision its own self-contained question/);
	expect(GUIDE).toMatch(/batch pending independent questions together into one multi-question dialog call/);
	expect(skill("plan")!.instructions).toMatch(
		/batch every decision.*into multi-question calls up to the tool's per-call cap.*with each decision as its own question/,
	);
});

test("review severity makes medium a bug someone will hit, never a settled or speculative case", () => {
	const prompt = reportPrompt("abc123");
	expect(prompt).not.toContain("happens less often");
	expect(prompt).toMatch(/real bug someone will hit less often/);
	expect(prompt).toMatch(/a challenge to a decision the base's quest Plan settled/);
	expect(contextPack("review").body).not.toContain("Give the three");
});

/** Branch advice stays maintainer-requested at stalled/decision prompts, and direct `/quest-advice --quest` stays read-only. */
test("no skill runs branch quest advise on its own, and the pick and stall prompts offer /quest-advice", () => {
	const advice = skill("advice")!;
	expect(advice.description).toMatch(/Use only when the user asks/);
	expect(advice.description).toMatch(/advice on a PR decision, a stuck branch, or a quest plan critique/);
	expect(advice.body).toMatch(/stay strictly read-only/);
	expect(advice.body).not.toMatch(/next apply|next decide|--force/);
	for (const name of ["review", "iterate", "afk"])
		expect(skill(name)!.body, name).not.toMatch(
			/run `\/quest-advice` once|run `quest advise` once|apply(?:ing)? (?:its )?advice/,
		);
	const review = skill("review")!.body;
	expect(review).toMatch(/run no `quest advise`: hand back what remains/);
	expect(review).toMatch(/accept, drop, or `\/quest-advice`/);
	expect(review).toMatch(/with `\/quest-advice` among its choices/);
	expect(review).toMatch(/else `\/quest-advice` for a stalled or disputed PR/);
	const iterate = skill("iterate")!.body;
	expect(iterate).toMatch(
		/run no `quest advise`: hand the PR back for the user's pick, which may be `\/quest-advice`/,
	);
	expect(iterate).toMatch(/a merge pick alone is no answer/);
	expect(GUIDE).toMatch(/Offer the recommended action \(`\/quest-merge`, `\/quest-advice`, skip, or delete\)/);
	expect(GUIDE).toMatch(
		/When recommending `\/quest-merge`, offer skip\. Otherwise also offer `\/quest-merge` and `\/quest-advice`/,
	);
	expect(GUIDE).toMatch(/offer no bare `\/quest-iterate`/);
	expect(GUIDE).not.toMatch(/Rethink it/);
	expect(advice.body).toContain(
		"An accept pick runs `QUEST_USER_ASKED=1 quest review --accept <reason>` with the same `--base` and `--branch` (without upstream write access, hand it off via `/quest-review`).",
	);
	expect(advice.body).toContain("Only the user closes the PR on a drop.");
	expect(advice.body).toMatch(/passing the PR's `--base <remote>\/<base>`/);
	const run = skill("run")!.body;
	expect(run).toMatch(/but not one at a review `next decide` or `checkpoint` stop: ask the user how to resolve it/);
	expect(run).toMatch(
		/when the user answers a decision with `\/quest-advice`, run it inline and keep the decision open/,
	);
	expect(run).toMatch(/no work beyond the claim pushed or in its checkout/);
});

/** Brainstorming stays read-only until the user picks what to spike or send to /quest-plan. */
test("brainstorm stays read-only, bounds spikes to throwaway worktrees, and loads its guide sections", () => {
	const brainstorm = skill("brainstorm")!;
	expect(brainstorm.skills).toEqual([]);
	expect(brainstorm.guide).toEqual(["Model", "Coordination", "Summaries", "Questions"]);
	expect(brainstorm.body).toMatch(/Stay read-only/);
	expect(brainstorm.body).toMatch(/throwaway worktree with no PR or remote write/);
	expect(brainstorm.body).toMatch(/\/quest-plan/);
});

/** Every triaged issue either gets tracked with the `quest` label or closed, asking only open decisions and external authors, for maintainers only. */
test("import requires write access, triages adversarially, asks only open decisions and external authors, and has no Leave open bucket", () => {
	const body = skill("import")!.body;
	expect(body).toMatch(/Requires write access to the target repository/);
	expect(body).toMatch(/Be adversarial:.*worth fixing/);
	expect(body).toMatch(/into `Plan`, `Fix`, or `Close` \(no `Leave open` bucket/);
	expect(body).toMatch(/Decide internal issues yourself, without asking/);
	expect(body).toMatch(/Give each asked issue its own self-contained question/);
	expect(body).toMatch(/batching pending issues into multi-question calls/);
	expect(body).toMatch(/Check each author's status against the repository.*never a guess/);
	expect(body).toMatch(/flag every issue whose author is external or unconfirmed/);
	expect(body).toMatch(/in its own single-issue call, never batched with maintainer or agent issues/);
	expect(body).toMatch(/blank-line spacing.*never one dense paragraph/);
	expect(body).toMatch(/after any `External issue`\/`Author unconfirmed` flag, lead with the full URL/);
	expect(body).toMatch(/Omit any verification section, code walk-through, or file\/line citations/);
	expect(body).toMatch(
		/proposed approach and one-sentence Goal.*in the selectable options.*offering milestone choices/,
	);
	expect(body).not.toMatch(/in one batch|one compact paragraph|milestone\/size/);
	expect(body).toMatch(/without a planning PR only when an existing quest already lists it in `## Closes`/);
	expect(body).toMatch(/if declined, leave it open unlabeled and report it in the summary/);
	expect(body).toMatch(/Add the `quest` label once the planning PR opens/);
	expect(body).toMatch(/factor listed upstreams and downstreams into every plan/);
	expect(GUIDE).toMatch(/upstreams and downstreams listed in the repository's `AGENTS\.md`/);
	expect(GUIDE).toMatch(/Factor upstream constraints and downstream consumers/);
	expect(skill("plan")!.body).toMatch(/listed upstreams' and downstreams' quest trees and consumers/);
	const run = skill("run")!.body;
	expect(run).toMatch(
		/Ask every remaining issue as one self-contained question per issue, blank-line spaced with no verification recap or milestone choices and approaches\/Goals in the selectable options/,
	);
	expect(run).not.toMatch(/one compact paragraph|milestone\/size/);
	expect(run).toMatch(
		/label its planned keepers `quest` on `\/quest-import`'s timing \(picked ones when the PR opens, the rest once it merges\)/,
	);
});

/** Multi-host orchestration builds on /quest-run via linked environments and remote worktree isolation. */
test("yolo builds on run and names linked-environment tools", () => {
	const yolo = skill("yolo")!;
	expect(yolo.skills).toEqual(["run"]);
	expect(yolo.body).toMatch(/t3_environment_links/);
	expect(yolo.body).toMatch(/t3_environment_read/);
	expect(yolo.body).toMatch(/t3_project_list/);
	expect(yolo.body).toMatch(/orchestrator_capabilities/);
	expect(yolo.body).toMatch(/t3_thread_list.*allProjects: true/);
	expect(yolo.body).toMatch(/nextCursor/);
	expect(yolo.body).toMatch(/linked worktree/);
});
