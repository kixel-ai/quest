# [S] Align shipped templates with no-token-pinching and remove redundant prose

## Goal

After a cross-host transcript check confirms no unintended regressions, remove token-pinching guidance and already-mechanized prose from shipped templates (`packages/cli/assets/CONTEXT.md`, synced `docs/context.md`, `packages/cli/assets/skills/plan.md`, and `packages/cli/assets/AGENTS.md`) on top of [#2948](https://github.com/kixel-ai/quest/pull/2948) so agents across every repository optimize for fast wall-clock iteration and maximal quality rather than cheap tokens.

Non-goals: auto-merging rule/skill edits (`agent_rules` requires a maintainer pick), or simplifying `run.md`/`yolo.md` onto `quest next --apply` (tracked separately in [#2939](https://github.com/kixel-ai/quest/pull/2939)).

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` and shipped-template audit):

- ✅ Remove token-pinching wording in `CONTEXT.md` and the `medium`-effort planning cap in `skills/plan.md`, and prune redundant prose in `packages/cli/assets/AGENTS.md` after a cross-host transcript check completes (rejected: keeping token-pinching wording in always-loaded context).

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
5. **Verification:** run `just gate` (confirming `packages/cli/test/skills.test.ts` byte budgets, stub sync, and `scripts/docs.test.ts`), and hand back for an explicit maintainer pick (`agent_rules`).

## Related

- [Direct agent-to-agent follow-up intake via host-configured target-repo sessions](/quest/m1/auto-import-t3-intake.md) - also edits `packages/cli/assets/CONTEXT.md` and `AGENTS.md`; coordinate byte budget
