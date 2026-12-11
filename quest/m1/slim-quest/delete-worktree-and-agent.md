# [L] Delete quest worktree registry/hooks and quest agent launcher

## Goal

Delete the `quest worktree` registry, disk-reservation, scratch-pruning, and Claude Code worktree-hook interception subsystem (`worktree.ts`, `worktree-hook.ts`, `tracked.ts`) along with the `quest agent` detached multi-harness launcher (`agent.ts`, `admission.ts`, `limit.ts`), keeping only plain `git worktree add` inside `quest start` and relying on T3 Code (`delegate_task`) / native harness subagents for agent orchestration and external host cleanup timers for worktree pruning.

Non-goals: deleting `quest gate` (slimmed separately via [gate-slot-pool.md](/quest/m1/gate-slot-pool.md)) or `quest start`'s automatic worktree creation from the default branch.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ keep slimmed `quest gate` (via [gate-slot-pool.md](/quest/m1/gate-slot-pool.md)), delete `quest worktree` registry/hooks (plain `git worktree` + host cleanup timer), and delete `quest agent` (1,659 LOC; use T3 `delegate_task` / harness subagents) (rejected: keeping `quest worktree` and deleting `quest agent` only; keeping all three). Supersedes `quest/m1/windows-prune-hint.md`.

- Remove the `quest worktree` and `quest agent` command groups from `packages/cli/src/main.ts` and delete `packages/cli/src/worktree.ts` (1,280 LOC), `packages/cli/src/worktree-hook.ts` (261 LOC), `packages/cli/src/tracked.ts` (442 LOC), `packages/cli/src/agent.ts` (1,659 LOC), `packages/cli/src/admission.ts` (158 LOC), and `packages/cli/src/limit.ts` (108 LOC), plus any dead supervision helpers in `packages/cli/src/supervise.ts` no longer needed by `quest gate`.
- Replace `quest start`'s call into `worktree.ts` with a minimal plain `git worktree add` helper under `.worktrees/` (no registry, disk reservations, or scratch cleanup state).
- Remove `--worktrees`/`--no-worktrees` and Claude `WorktreeCreate`/`WorktreeRemove` hook installation from `quest setup` (`packages/cli/src/hooks.ts`), remove the `agentWait` rule from `packages/cli/src/rules.ts`, and remove `quest agent` / `quest worktree` from `runningTasks`.
- Update `assets/AGENTS.md`, `assets/CONTEXT.md`, and `assets/skills/` (`run.md`, `yolo.md`) to drop `quest agent` (`start`/`resume`/`wait`/`admit`/`stop`) and `quest worktree remove` references (plain `git worktree remove` where needed), and delete `test/worktree*.test.ts`, `test/agent.test.ts`, `test/admission.test.ts`, `test/limit.test.ts`, `test/tracked.test.ts`.
- Downstream host cleanup (`clean-worktrees.py`) tracked in [kixel-ai/dotfiles#878](https://github.com/kixel-ai/dotfiles/issues/878).
- Verification: `just check` and `just test` pass.

## Required

- [Make the lost-record agent test await its fake instead of the wall clock](/quest/m0/agent-late-thread-race.md) - avoids colliding with the ready PR touching `test/agent.test.ts`
