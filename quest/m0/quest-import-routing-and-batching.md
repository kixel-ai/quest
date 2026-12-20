# [S] Cut quest-import cost via routing, handoff, and batching

## Goal

Cut `/quest-import`'s API spend (`$685/wk` pure import, 58% Antigravity) and Antigravity quota drain by moving read-only triage and inline `Fix` PRs off Antigravity, passing verified triage evidence to the plan writer, splitting large/distinct `Plan` PRs, and hardening coordinator delegation hygiene in `assets/skills/import.md` and `assets/AGENTS.md`.

Non-goals: moving quest plan writing off `--role advice` (writing plans stays strictly on `Neon -> Fable`, never Astra), dropping review on `quest-import/*` PRs, or changing built-in model ladders (`packages/cli/src/models.ts`).

## Plan

Decided 2026-12-20 (maintainer, `/quest-plan`, grounded in 7-day ClickHouse telemetry and T3 transcripts across `fedora`, `mini`, `azure-x64`, and `azure-arm`):
- ✅ Switch read-only triage directly to `quest models M` (code ladder: Astra medium → Opus high → Neon high) and pass triage's verified file:line evidence into the `--role advice` writer brief so writers stop re-reading the codebase cold (rejected: keeping triage on `--role advice`; 75/25 CLI split for triage).
- ✅ Keep quest plan writing strictly on `--role advice` (`Neon -> Fable`) — never Astra (rejected: piloting Astra for plan writing).
- ✅ Split inline `Fix` PRs out of the `advice` writer into separate parallel `quest models XS` code-ladder worktree tasks, keeping the `--role advice` writer markdown-only, and split `[L]`/`[XL]` quests or distinct epics into their own `quest-import/*` PRs rather than bundling all keepers together (rejected: one PR per keeper; keeping all `Plan` keepers in one PR; keeping inline fixes in the advice writer).
- ✅ Harden `assets/AGENTS.md` (`Coordination`) and `assets/skills/import.md` to require explicit `target.providerInstanceId`, `target.model`, and `target.options` on every `delegate_task` (never omit them when setting `environmentId`/`projectId`), prefer Claude for `/quest-import` coordinators (matching `assets/skills/run.md`), rotate long sessions, batch `quest wait --land <pr...>` into one call, and avoid chaining `/quest-yolo` inside an existing `quest-import` thread.

Implementation guidance:
1. Update `assets/skills/import.md`:
   - `## Loop`: delegate read-only triage on `quest models M` (code ladder, no `--role advice`). Dispatch each inline `Fix` keeper in its own parallel `quest models XS` worktree task; dispatch `Plan` keepers to `--role advice` writers with triage's verified evidence (`file:line`, checked PRs/quests), splitting `[L]`/`[XL]` quests and distinct epics into separate `quest-import/<slug>` PRs so small keepers stay small and avoid whole-batch `L`/`XL` re-reviews.
   - `## Loop`: add coordinator hygiene mirroring `assets/skills/run.md` (prefer Claude for coordinators, rotate long threads, batch `quest wait --land <pr...>` into one call, start a fresh thread when transitioning to `/quest-yolo`).
   - `## Write`: reflect that inline `Fix` PRs run in separate code-ladder worktrees and `Plan` writers stay focused on `quest-import/<slug>` quests using briefed evidence without re-fetching issues or repeating triage archaeology.
2. Update `assets/AGENTS.md` (`## Coordination`): require explicit `target.providerInstanceId`, `target.model`, and `target.options` on every `delegate_task` call so coordinators never silently inherit their own provider/model (especially Antigravity) onto local or remote workers.
3. Keep rule/skill wording terse per `Prompting` and verify Claude Code's 10,000-char hook budget and `README.md` sync pass `just check` and `just test`.

## Related

- [Delete oversized changed-line review bump](/quest/m0/delete-oversized-review-bump.md) - removes the line-count review bump on large diffs
- [Guard delegate_task provider routing in PreToolUse hooks](/quest/m0/delegate-provider-guardrail.md) - enforces explicit `delegate_task` provider/model in hooks
