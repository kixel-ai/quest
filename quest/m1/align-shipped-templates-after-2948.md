# [S] Align shipped templates with no-token-pinching and remove redundant prose

## Goal

After a cross-host transcript check confirms no unintended regressions, remove token-pinching guidance and already-mechanized prose from shipped templates (`packages/cli/assets/CONTEXT.md`, synced `docs/context.md`, `packages/cli/assets/skills/plan.md`, and `packages/cli/assets/AGENTS.md`) on top of [#2948](https://github.com/kixel-ai/quest/pull/2948), and delete the stale pre-production shim-ban sentence from `repositoryContext()` (`packages/cli/src/quest/context.ts`) and the `"non-prod"` framing in `docs/ci.md`, so agents across every repository optimize for fast wall-clock iteration and maximal quality rather than cheap tokens and `[repo] decisions = "orchestrator"` works cleanly on live-fleet and deployed-boundary repositories without adding a new `quest.toml` field.

Non-goals: auto-merging rule/skill edits (`agent_rules` requires a maintainer pick), adding a `[repo] lifecycle` field to `quest.toml`, re-implementing `agy` `PreToolUse` hooks (already shipped in `packages/cli/src/quest/hooks/agy.ts`), or simplifying `run.md`/`yolo.md` onto `quest next --apply` (tracked separately in [#2939](https://github.com/kixel-ai/quest/pull/2939)).

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` and shipped-template audit, and `/quest-import` triage of [#2952](https://github.com/kixel-ai/quest/issues/2952)):

- ✅ Remove token-pinching wording in `CONTEXT.md` and the `medium`-effort planning cap in `skills/plan.md`, and prune redundant prose in `packages/cli/assets/AGENTS.md` after a cross-host transcript check completes (rejected: keeping token-pinching wording in always-loaded context).
- ✅ Delete the stale pre-production shim-ban sentence (`"In pre-production, breaking changes, clean refactors, and direct schema changes are welcome, so do not add compatibility shims."`) in `repositoryContext()` (`packages/cli/src/quest/context.ts:109`) and drop `"non-prod"` in `docs/ci.md:19`, folding [#2952](https://github.com/kixel-ai/quest/issues/2952) into this quest (Part 1's `CONTEXT.md` token-pinching wording is already planned here, and Part 3's `agy` `PreToolUse` hooks already shipped in [#1585](https://github.com/kixel-ai/quest/pull/1585), [#1878](https://github.com/kixel-ai/quest/pull/1878), and [#2484](https://github.com/kixel-ai/quest/pull/2484)) (rejected: standalone `[XS]` quest; rephrasing sentence 2; adding `[repo] lifecycle = "pre-production" | "live-fleet"` to `quest.toml`).

Implementation:

1. **Cross-host transcript audit (per `AGENTS.md`):** check recent planning and implementation transcripts across hosts to verify removing the `medium`-effort planning cap and the two redundant `AGENTS.md` lines introduces no observed mistake.
2. **`packages/cli/assets/CONTEXT.md` & synced `docs/context.md`:**
   - Replace `"Favor fast, cheap iteration (CPU, CI, tokens); fix friction (slow builds, flakes) in scope, else file it."` with `"Optimize for fast iteration (builds, tests, CI)—never pinch tokens over quality or speed; fix friction in scope, else file it."` (tightening wording cleanly so `CONTEXT.md` stays strictly `<= 2,800` bytes; after `#2948`, `CONTEXT.md` sits at `2,774/2,800` bytes).
   - Sync `docs/context.md` with `CONTEXT` + `CHECKED_CONTEXT` as verified by `packages/cli/test/skills.test.ts:169`.
3. **`packages/cli/assets/skills/plan.md`:**
   - Delete line 8 (`"Plan at medium effort unless the user asks for a deep architecture spike."`) so `/quest-plan` runs at full strength by default.
4. **`packages/cli/assets/AGENTS.md`:**
   - Delete `"Never push --no-verify."` from `## Workspace checkpoint` (already mechanically enforced by `RULES.noVerify` in `packages/cli/src/quest/rules.ts:53`).
   - Delete `"- Workflows that run on PRs or branches stay read-only."` from `## PR hygiene` (already covered by `packages/cli/assets/context/ci.md:3` and enforced mechanically by `arbitre`).
5. **`packages/cli/src/quest/context.ts:98-114` & `docs/ci.md:19`:**
   - Delete sentence 2 (`"In pre-production, breaking changes, clean refactors, and direct schema changes are welcome, so do not add compatibility shims."`) from `repositoryContext()` (`packages/cli/src/quest/context.ts:109`), retaining sentence 1 (which already preserves irreversible/destructive-prod-data/schema, trust-boundary, and `agent_rules` gates; universal preference against shims lives in `CONTEXT.md` and per-repo rollout rules belong in `AGENTS.md`). Note `packages/cli/src/quest/context.ts` is designated `agent_rules` ([2026-12-29-orchestrator-advice-and-quest-drop.md](/docs/decisions/2026-12-29-orchestrator-advice-and-quest-drop.md), [Harden destructive-migration landing gates, agent_rules coverage, and VISION/AGENTS doc checks](/quest/m0/harden-land-and-agent-rules-gates.md)), matching the existing maintainer-pick handback of this quest.
   - Update `docs/ci.md:19` to drop `"non-prod"` from the `[repo] decisions` comment so docs align with `VISION.md:6` and [#2948](https://github.com/kixel-ai/quest/pull/2948).
6. **Verification:**
   - Update `packages/cli/test/hooks-session.test.ts:43-58` (which currently asserts the deleted pre-production shim-ban substring) to verify `SessionStart` injects sentence 1 only for `decisions = "orchestrator"` and omits the deleted substring, and add `quest context` CLI coverage in `packages/cli/test/hooks-session.test.ts:242-255` for `decisions = "orchestrator"`.
   - Run `just gate` (confirming `packages/cli/test/skills.test.ts` byte budgets, stub sync, and `scripts/docs.test.ts`), and hand back for an explicit maintainer pick (`agent_rules`).

## Closes

- [#2952](https://github.com/kixel-ai/quest/issues/2952)

## Related

- [Direct agent-to-agent follow-up intake via host-configured target-repo sessions](/quest/m1/auto-import-t3-intake.md) - also edits `packages/cli/assets/CONTEXT.md` and `AGENTS.md`; coordinate byte budget
- [Enable orchestrator decisions on kixel-ai/quest](/quest/m1/enable-orchestrator-decisions.md) - switching kixel-ai/quest to orchestrator mode exposes the stale pre-production banner against AGENTS.md's expand-contract rule
