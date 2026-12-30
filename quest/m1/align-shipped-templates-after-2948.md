# [S] Align shipped templates and orchestrator context with no-token-pinching and live-fleet rules

## Goal

After a cross-host transcript check confirms no unintended regressions, consolidate all remaining post-[#2948](https://github.com/kixel-ai/quest/pull/2948) / post-[#2954](https://github.com/kixel-ai/quest/pull/2954) template, context, and root-instruction cleanups into one maintainer-picked `agent_rules` PR: remove token-pinching guidance and already-mechanized prose from `packages/cli/assets/{CONTEXT.md,AGENTS.md,skills/plan.md}` (and synced `docs/context.md`), replace the hardcoded `"In pre-production ... do not add compatibility shims"` clause in `packages/cli/src/quest/context.ts` so live-fleet and expand-contract orchestrator repos no longer contradict injected context, and finish `#2954`'s missed `CONTRIBUTING.md` removal from root `AGENTS.md:5`.

Non-goals: auto-merging rule/skill edits (`agent_rules` requires a maintainer pick), adding a new `lifecycle` field to `quest.toml`, building new Antigravity (`agy`) PreToolUse hooks (already implemented and tested in `packages/cli/src/quest/hooks/agy.ts`, `settings.ts`, `hooks-rules.test.ts`, and `hooks-setup.test.ts`), or simplifying `run.md`/`yolo.md` onto `quest next --apply` (tracked separately in [#2939](https://github.com/kixel-ai/quest/pull/2939)).

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit, amended in 24h audit of `v0.39.43..HEAD` covering [kixel-ai/quest#2952](https://github.com/kixel-ai/quest/issues/2952)):

- ✅ Remove token-pinching wording in `CONTEXT.md` and the `medium`-effort planning cap in `skills/plan.md`, prune redundant prose in `packages/cli/assets/AGENTS.md`, soften `packages/cli/src/quest/context.ts:109`'s orchestrator banner so live-fleet / expand-contract repos do not contradict `"In pre-production ... do not add compatibility shims"` (without adding a new `quest.toml` `lifecycle` key), and finish removing `CONTRIBUTING.md` from root `AGENTS.md:5` — all in one `agent_rules` PR after a cross-host transcript check (rejected: keeping token-pinching wording; adding a separate `quest.toml` `lifecycle` config dimension; splitting into multiple `agent_rules` PRs).

Implementation:

1. **Cross-host transcript audit (per `AGENTS.md`):** check recent planning and implementation transcripts across hosts to verify removing the `medium`-effort planning cap and the two redundant `AGENTS.md` lines introduces no observed mistake.
2. **`packages/cli/assets/CONTEXT.md` & synced `docs/context.md`:**
   - Replace `"Favor fast, cheap iteration (CPU, CI, tokens); fix friction (slow builds, flakes) in scope, else file it."` with `"Optimize for fast iteration (builds, tests, CI)—never pinch tokens over quality or speed; fix friction in scope, else file it."` (tightening wording cleanly so `CONTEXT.md` stays strictly `<= 2,800` bytes; after `#2948`, `CONTEXT.md` sits at `2,774/2,800` bytes).
   - Sync `docs/context.md` with `CONTEXT` + `CHECKED_CONTEXT` as verified by `packages/cli/test/skills.test.ts:169`.
3. **Live-fleet / expand-contract orchestrator context (`packages/cli/src/quest/context.ts:109`):**
   - Replace `"In pre-production, breaking changes, clean refactors, and direct schema changes are welcome, so do not add compatibility shims."` with `"Prefer clean refactors over permanent compatibility shims; follow any deployed expand-contract or live-fleet rollout rules in AGENTS.md."` so repositories like `kixel-ai/dotfiles` and `kixel-ai/quest` do not contradict injected context.
   - Update unit/snapshot assertions in `packages/cli/test/` covering `repositoryContext()`.
4. **`packages/cli/assets/skills/plan.md`:**
   - Delete line 8 (`"Plan at medium effort unless the user asks for a deep architecture spike."`) so `/quest-plan` runs at full strength by default.
5. **`packages/cli/assets/AGENTS.md` and root `AGENTS.md:5`:**
   - In `packages/cli/assets/AGENTS.md`: delete `"Never push --no-verify."` from `## Workspace checkpoint` (already mechanically enforced by `RULES.noVerify` in `packages/cli/src/quest/rules.ts:53`) and `"- Workflows that run on PRs or branches stay read-only."` from `## PR hygiene` (already covered by `packages/cli/assets/context/ci.md:3` and enforced mechanically by `arbitre`).
   - In root `AGENTS.md:5`: drop `CONTRIBUTING.md` from the `agent_rules` ask-before-editing list (`#2954`'s PR description intended to align it with `packages/core/src/paths.ts:116-130`, where `CONTRIBUTING.md` is not in `INSTRUCTIONS`).
6. **Confirm Antigravity (`agy`) hook parity for `#2952`:**
   - Verify in `packages/cli/src/quest/hooks/agy.ts`, `settings.ts`, and `packages/cli/test/hooks-rules.test.ts` / `hooks-setup.test.ts` that `quest setup` installs `quest hook --harness agy` on `~/.gemini/config/hooks.json` and T3 Antigravity profiles enforcing `--no-verify`, global installs, `/tmp` clones, `pkill`/`killall`, and CPU-loading flake guards, noting the evidence in PR `## Validation` so `#2952` closes cleanly.
7. **Verification:** run `just gate` (confirming `packages/cli/test/skills.test.ts` byte budgets, stub sync, `repositoryContext` tests, and `scripts/docs.test.ts`), and hand back for an explicit maintainer pick (`agent_rules`).

## Closes

- [kixel-ai/quest#2952](https://github.com/kixel-ai/quest/issues/2952) - removes token-pinching from `CONTEXT.md`, aligns the orchestrator banner for live-fleet/expand-contract repos, and confirms existing `agy` PreToolUse hook parity

## Related

- [Direct agent-to-agent follow-up intake via host-configured target-repo sessions](/quest/m1/auto-import-t3-intake.md) - also edits `packages/cli/assets/CONTEXT.md` and `AGENTS.md`; coordinate byte budget
