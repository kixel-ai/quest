import { expect, test } from "bun:test";

import {
	changesCodeowners,
	instructionHits,
	instructionReason,
	matches,
	patternError,
	protectedHits,
	protectedPathHits,
	protectedPathReason,
	protectedReason,
} from "../src/paths";

test("a pattern is a path from the root whose * stays in a segment and whose ** spans segments", () => {
	const cases: [string, string, boolean][] = [
		// A plain path matches itself and everything under it, with or without a trailing slash.
		["src/billing", "src/billing", true],
		["src/billing", "src/billing/charge.ts", true],
		["src/billing/", "src/billing/charge.ts", true],
		["src/billing", "src/billing-old/charge.ts", false],
		["src/billing", "lib/src/billing/charge.ts", false],
		// `*` and `?` stay within one segment, from the root.
		["*.md", "README.md", true],
		["*.md", "docs/guide.md", false],
		["src/*/wire.ts", "src/moq/wire.ts", true],
		["src/*/wire.ts", "src/moq/lite/wire.ts", false],
		["v?.proto", "v2.proto", true],
		["v?.proto", "v10.proto", false],
		// `**` is any number of segments, none included.
		["**/*.proto", "wire.proto", true],
		["**/*.proto", "a/b/wire.proto", true],
		["src/**/wire.ts", "src/wire.ts", true],
		["src/**/wire.ts", "src/a/b/wire.ts", true],
		["src/**", "src", true],
		["src/**", "src/a/b", true],
		["**", "anything/at/all", true],
		// Adjacent `**` segments match what one does.
		["**/**/wire.proto", "wire.proto", true],
		["**/**/wire.proto", "a/b/wire.proto", true],
		["src/**/**/wire.ts", "src/wire.ts", true],
		["src/**/**/wire.ts", "src/a/wire.ts", true],
		["src/**/**", "src/a/b", true],
		["src/**/**", "lib/a", false],
		// A line break in a path is just another character, so it escapes no `**` or directory rule.
		["src/**", "src/a\nb/c.ts", true],
		["**", "a\nb", true],
		["src/**/wire.ts", "src/a\nb/wire.ts", true],
		["src/billing", "src/billing/a\nb.ts", true],
		["src/billing/", "src/billing/\n", true],
		["*.md", "a\nb.md", true],
		// Regular expression characters are literal.
		["a.b+c", "a.b+c", true],
		["a.b+c", "aXbbc", false],
	];
	for (const [pattern, path, expected] of cases) {
		expect(patternError(pattern), pattern).toBeNull();
		expect(matches(pattern, path), `${pattern} ${path}`).toBe(expected);
	}
	for (const [pattern, why] of [
		["", "empty"],
		["/etc", "starts with /"],
		["src//x", "empty, `.`, or `..` segment"],
		["../x", "`..` segment"],
		["src/**x", "whole segment"],
		["{a,b}", "do not support"],
		["src/[ab]", "do not support"],
		["has space", "do not support"],
	] as const)
		expect(patternError(pattern), pattern).toContain(why);
});

test("only workflows and actions are protected, with why", () => {
	expect(protectedHits([".github/workflows/ci.yml", "src/a.ts", ".github/actions/setup/action.yml"])).toEqual([
		{ path: ".github/workflows/ci.yml", rule: expect.objectContaining({ pattern: ".github/workflows/" }) },
		{ path: ".github/actions/setup/action.yml", rule: expect.objectContaining({ pattern: ".github/actions/" }) },
	]);
	for (const path of [".github/dependabot.yml", "RISK.md", "docs/.github/workflows/ci.yml", ".github/workflows-old/x"])
		expect(protectedHits([path]), path).toEqual([]);
	expect(protectedReason(["src/a.ts", ".github/workflows/ci.yml"])).toBe(
		"it changes .github/workflows/ci.yml, which is protected: workflows run with the repository's secrets",
	);
	expect(protectedReason(["src/a.ts"])).toBeNull();
});

test("a person picks a change to a workflow, an action, or the code owners, in the order its paths come", () => {
	const workflow =
		"it changes .github/workflows/ci.yml, which is protected: workflows run with the repository's secrets";
	const owners = (path: string) => `it changes ${path}, which sets the repository's code owners`;
	expect(protectedPathReason([".github/workflows/ci.yml"])).toBe(workflow);
	expect(protectedPathReason([".github/actions/setup/action.yml"])).toContain("actions run in workflows");
	for (const path of ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"])
		expect(protectedPathReason(["src/a.ts", path]), path).toBe(owners(path));
	for (const path of ["src/CODEOWNERS", "CODEOWNERS.md", "quest.toml", "app/quest.toml", ".github/dependabot.yml"])
		expect(protectedPathReason([path]), path).toBeNull();
	expect(protectedPathReason([])).toBeNull();
	expect(protectedPathReason(["CODEOWNERS", ".github/workflows/ci.yml"])).toBe(owners("CODEOWNERS"));
	expect(protectedPathHits([".github/workflows/ci.yml", "src/a.ts", "CODEOWNERS"])).toEqual([
		{ path: ".github/workflows/ci.yml", reason: workflow },
		{ path: "CODEOWNERS", reason: owners("CODEOWNERS") },
	]);
});

test("code owners change only at the paths GitHub reads them from", () => {
	for (const path of ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"])
		expect(changesCodeowners(["src/a.ts", path]), path).toBe(true);
	expect(changesCodeowners(["src/CODEOWNERS", "CODEOWNERS.md"])).toBe(false);
});

test("agent instructions, skills, and context match across harnesses and shipped assets", () => {
	for (const path of [
		"AGENTS.md",
		"nested/CLAUDE.md",
		"docs/GEMINI.md",
		"REVIEW.md",
		"VISION.md",
		"docs/VISION.md",
		"skills/clean/SKILL.md",
		"sub/AGENTS.override.md",
		".claude/settings.json",
		"sub/.claude/settings.local.json",
		".claude/rules/a.md",
		".agents/skills/quest-run/SKILL.md",
		".codex/rules/a.md",
		".codex/skills/x/a.md",
		".gemini/rules/a.md",
		".gemini/skills/x/a.md",
		"packages/cli/assets/CONTEXT.md",
		"packages/cli/assets/VISION.md",
		"packages/cli/assets/context/rust.md",
		"packages/cli/assets/skills/plan.md",
		"packages/core/src/paths.ts",
		"packages/core/src/pr-policy.ts",
		"packages/core/src/manifest-decisions.ts",
		"packages/core/src/land-pick.ts",
		"packages/core/src/command.ts",
		"packages/core/src/wrappers.ts",
		"packages/core/src/cmd.ts",
		"packages/core/src/pr-body-policy.ts",
		"packages/cli/src/pr/landing-gates.ts",
		"packages/cli/src/quest/github-writes.ts",
		"packages/land/src/land-gates.ts",
		"packages/github/src/review-trust.ts",
		"packages/github/src/signal-gates.ts",
		"packages/cli/src/quest/context.ts",
		"packages/cli/src/quest/rules.ts",
		"packages/cli/src/quest/command-input.ts",
		"packages/cli/src/quest/directory.ts",
		"packages/cli/src/quest/skills.ts",
		"packages/cli/src/review/prompt.ts",
		"packages/cli/src/quest/hooks/shared.ts",
		"docs/context.md",
		"docs/vision.md",
	]) {
		expect(instructionHits([path]), path).toEqual([path]);
		expect(instructionReason(["src/a.ts", path]), path).toBe(`it changes ${path}, which steers agents`);
	}
	for (const path of [
		"src/a.ts",
		"README.md",
		"CONTRIBUTING.md",
		"docs/review.md",
		"docs/guide.md",
		"src/skills/a.ts",
	]) {
		expect(instructionHits([path]), path).toEqual([]);
		expect(instructionReason([path]), path).toBeNull();
	}
});

test("protects extracted gate modules while leaving their large callers routine", () => {
	for (const path of [
		"packages/core/src/manifest-decisions.ts",
		"packages/core/src/land-pick.ts",
		"packages/core/src/command.ts",
		"packages/cli/src/pr/landing-gates.ts",
		"packages/cli/src/quest/github-writes.ts",
		"packages/land/src/land-gates.ts",
		"packages/github/src/review-trust.ts",
		"packages/github/src/signal-gates.ts",
	])
		expect(instructionHits([path]), path).toEqual([path]);
	for (const path of [
		"packages/core/src/manifest-parse.ts",
		"packages/core/src/pr-body.ts",
		"packages/land/src/land.ts",
		"packages/github/src/signals.ts",
	])
		expect(instructionHits([path]), path).toEqual([]);
});
