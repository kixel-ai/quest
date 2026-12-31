# [S] Slim composed skills, delete hook-enforced guide prose, and deduplicate REVIEW.md

## Goal

Reclaim inline-budget headroom across Quest's composed skills (`import` at 14,654/15,000 chars before `VISION.md`, `finish` at 13,429/15,000), delete every guide prose rule already enforced mechanically by `pr-body.ts` or `quest hook`, eliminate ~120 `gh pr edit` hook denials per 5 days by naming `quest pr edit` in writer instructions, centralize the repeated human-only gate list (preserving AFK-only holds), trim `Coordination` after PR #3000 lands, and remove rubric duplication between `packages/cli/assets/REVIEW.md` and `packages/cli/src/review/prompt.ts`.

Non-goals: re-editing `run.md`/`yolo.md` ahead of PR #3000 (`/quest/m1/cli-redesign/simplify-coordinator-skills.md`), triaging or folding [#3025](https://github.com/kixel-ai/quest/issues/3025) / [#3026](https://github.com/kixel-ai/quest/issues/3026) (left to `/quest-import`), or auto-merging `agent_rules` edits (the implementation PR requires an explicit maintainer pick).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after cross-host context audit + guard-over-prose direction): ✅ delete guide rules already enforced mechanically (`pr-body.ts` `Size:`/`Implementer:`, `quest hook` `questBranch`/`worktreeRemove`/local `isolation: "worktree"`), approve all skill and `REVIEW.md` slimming items, sequence `Coordination` trimming after PR #3000, and leave `#3025`/`#3026` to `/quest-import` (rejected: keeping hook-enforced prose in `packages/cli/assets/AGENTS.md`; folding `#3025`/`#3026` into this plan now).

- **Delete mechanically enforced prose from `packages/cli/assets/AGENTS.md`:**
  - `PR hygiene` (`:56`): remove `"Keep Size: in ## Models, and add no Implementer: line."` (already enforced mechanically by `packages/core/src/pr-body.ts:553,618` on every PR body write).
  - `Execution` (`:44`): remove `"never delete or rename a conflicting one"` for `quest/<path>` branches (enforced mechanically by `RULES.questBranch` from `/quest/m0/chained-pin-push-and-sleep-poll-hook.md`).
  - `Coordination` (`:64-73`): remove only the local `isolation: "worktree"` prose that `delegationDenied` (`packages/cli/src/quest/hooks/shared.ts:47-63`) enforces unconditionally, worktree-removal cleanliness/push/nested-`.git` prose (`:73`, enforced mechanically by `RULES.worktreeRemove`), and admission/routing mechanics automated by `quest next --apply` (PR #3000). **Keep** the explicit `target.providerInstanceId`, `target.model`, `target.options`, and Codex `spawn_agent` clauses because `delegationDenied` checks `providerInstanceId`/`model` only remotely or from Antigravity and does not enforce `target.options` or `spawn_agent`.
- **Name `quest pr edit` in writer instructions:**
  - Update `PR hygiene` (`packages/cli/assets/AGENTS.md:53-58`) and `packages/cli/assets/skills/start.md:8` to explicitly name `quest pr edit` for PR body / `## Validation` updates (eliminating the ~18% `gh pr edit` bounce rate across 3,241 recent sessions), and carry `"read CONTRIBUTING.md before a PR"` in `PR hygiene`.
- **Decouple `packages/cli/assets/skills/finish.md` from `skills: run`:**
  - Replace `skills: run` with `skills: merge` and `guide: Merge picks, Summaries`, carrying concise inline wind-down rules covering active-PR dispatch (`routeCommand`, worktree isolation, `quest pr handoff`), worktree/branch sweep, and ending the loop with `quest loop --clear`, so composed `finish` drops from 13,429 chars to ~7k without losing dispatch or loop-clear instructions.
- **Slim `packages/cli/assets/skills/import.md` to ~10.8k or less before `VISION.md`:**
  - Drop rules already stated in `grill`, `Merge picks`, and `repositoryContext`, and avoid pulling unneeded transitive guide sections so `quest skill import` plus this repository's `VISION.md` (~4 KB) fits comfortably under `INLINE_LIMIT / 2` (15,000 chars).
- **Centralize the shared human-only gate list (excluding AFK-only holds):**
  - Define the canonical human-only gate set once in `Merge picks` (`packages/cli/assets/AGENTS.md`) and `repositoryContext` (`packages/cli/src/quest/context.ts`), and have `grill.md`, `review.md`, and `import.md` reference it tersely instead of repeating the same 8-item tuple. Keep `afk.md`'s `Hard gates` distinct for AFK-only holds (`another person's stale claim or hold`, disputed `Security pass:`, second review lock, closing PRs/unresolved human issues, external comments, and human-only steps), deduplicating only items already stated verbatim in `Merge picks`.
- **Deduplicate `packages/cli/assets/REVIEW.md` vs. `packages/cli/src/review/prompt.ts` (`:21-60`):**
  - Keep severity definitions, decision-flagging scope, and finding criteria in `REVIEW.md`—moving `"never report a low note again in a later round"` from `packages/cli/src/review/prompt.ts:27` into `REVIEW.md`'s later-rounds section so it is preserved—and trim `SEVERITY`, `DECISIONS`, and `REPORT_BODY` in `prompt.ts` down to JSON-schema field mechanics only.
- **Verification:**
  - Refresh skill stubs if frontmatter changed (`bun run --silent quest init`), run `bun test packages/cli/test/skills.test.ts` (including a check that `import` rendered with this repository's `VISION.md` fits under `INLINE_LIMIT / 2`), review prompt/engine tests, `scripts/docs.test.ts`, and `just gate`.

## Required

- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - `Coordination` trimming builds on `quest next --apply`
- [Replace shell prose rules with mechanical hooks and rewrite chained git push](/quest/m0/chained-pin-push-and-sleep-poll-hook.md) - `RULES.questBranch` and `RULES.worktreeRemove` must land before deleting their guide prose

## Related

- [Direct agent-to-agent follow-up intake](/quest/m1/auto-import-t3-intake.md) - later extends `import.md` once host intake deploys
- [review: reduce false-positive plan_override askFirst triggers](https://github.com/kixel-ai/quest/issues/3026) - complementary `prompt.ts`/`askFirst` tightening tracked separately
