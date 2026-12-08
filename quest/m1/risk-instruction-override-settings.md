# [XS] Cover AGENTS.override.md and .claude/settings.json in instruction risk floor

## Goal

Add `**/AGENTS.override.md` and `.claude/settings.json` / `.claude/settings.local.json` (at any depth, matching `INSTRUCTIONS`) to the built-in agent-instruction `medium` risk floor and `NEVER_LOW` list in `packages/core/src/core/risk.ts`, and add `AGENTS.override.md` (not JSON settings) to `PROMPTING_FILES` in `packages/cli/src/context.ts`, while keeping `high` rules dominant.

Non-goals: injecting or executing candidate settings files during context loading, adding prose prompting rules to JSON files, or lowering any `high` path rule.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1571](https://github.com/kixel-ai/quest/issues/1571)): ✅ plan in `m1` requiring [Enforce a built-in medium review floor for agent-instruction changes](/quest/m1/risk-instruction-medium-floor.md) ([kixel-ai/quest#1558](https://github.com/kixel-ai/quest/pull/1558)) so it extends the shared matcher cleanly once that PR lands.

Verified on `main`:

- `packages/cli/src/context.ts:96` lists `PROMPTING_FILES = new Set(["AGENTS.md", "CLAUDE.md", "REVIEW.md", "CONTRIBUTING.md", "CONTEXT.md", "SKILL.md"])` without `AGENTS.override.md`.
- Open PR [kixel-ai/quest#1558](https://github.com/kixel-ai/quest/pull/1558) introduces `INSTRUCTIONS`, `instructionPaths()`, and `NEVER_LOW` coverage in `packages/core/src/core/risk.ts` without `AGENTS.override.md` or `.claude/settings{,.local}.json`.

Implementation notes:

- In `packages/core/src/core/risk.ts`, add `**/AGENTS.override.md`, `**/.claude/settings.json`, and `**/.claude/settings.local.json` to `INSTRUCTIONS` (so they automatically join `NEVER_LOW` and the `medium` floor on add, edit, delete, and both sides of a rename, and invalidate `review.ts`'s classification `defaults` cache key).
- In `packages/cli/src/context.ts`, add `AGENTS.override.md` to `PROMPTING_FILES`, keeping `.claude/settings*.json` out of prose prompting injection.
- Update `README.md` and `quest review --help` if they enumerate the built-in instruction paths.
- Add unit tests covering `AGENTS.override.md` and `.claude/settings.json` / `.claude/settings.local.json` (edit, delete, rename into/out of path, `**/*.md` / `**` `## Low` refusal via `NEVER_LOW`, `## High` overlap staying `high`, and an ordinary `settings.json` outside `.claude/` staying `low` as a control).

## Required

- [Enforce a built-in medium review floor for agent-instruction changes](/quest/m1/risk-instruction-medium-floor.md) - introduces the built-in `INSTRUCTIONS` matcher and `NEVER_LOW` floor

## Closes

- [#1571](https://github.com/kixel-ai/quest/issues/1571)
