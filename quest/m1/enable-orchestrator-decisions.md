# [XS] Enable orchestrator decisions on kixel-ai/quest

## Goal

Set `decisions = "orchestrator"` under `[repo]` in `quest.toml` so `kixel-ai/quest` dogfoods autonomous orchestrator decision-making once `agent_rules` protects every gate-defining file (`paths.ts`, `pr-policy.ts`, `context.ts`, `rules.ts`, `hooks/`, and `docs/context.md`).

Non-goals: weakening human-only gates (`agent_rules`, `trust_boundary`, `irreversible`, `destructive_migration`, `quest_drop`, releases, or external contributors), or modifying other repositories' `quest.toml` files.

## Plan

Decided 2026-12-29 (maintainer, [2026-12-29-orchestrator-advice-and-quest-drop.md](/docs/decisions/2026-12-29-orchestrator-advice-and-quest-drop.md) and follow-up `/quest-plan`):

- ✅ Switch `kixel-ai/quest` to `[repo] decisions = "orchestrator"` once `paths.ts`, `pr-policy.ts`, `context.ts`, `rules.ts`, `hooks/`, and `docs/context.md` are mechanically protected under `agent_rules` (`#2948`'s `quest_drop` and `irreversible` guards are already live on `main`) (rejected: enabling orchestrator mode before `agent_rules` covers those files; keeping `kixel-ai/quest` permanently on `decisions = "maintainer"`).

Implementation:

1. Verify on `main` that `INSTRUCTIONS` (`packages/core/src/paths.ts`) covers `packages/core/src/paths.ts`, `packages/core/src/pr-policy.ts`, `packages/cli/src/quest/context.ts`, `packages/cli/src/quest/rules.ts`, `packages/cli/src/quest/hooks/`, and `docs/context.md`.
2. Add `decisions = "orchestrator"` under `[repo]` in `quest.toml`.
3. Verify `just gate` passes (note `quest.toml` is a protected path so this PR lands via a maintainer pick).

## Required

- [Harden destructive-migration landing gates, agent_rules coverage, and VISION/AGENTS doc checks](/quest/m0/harden-land-and-agent-rules-gates.md) - protects `paths.ts`, `pr-policy.ts`, `context.ts`, `rules.ts`, `hooks/`, and `docs/context.md` under `agent_rules`
