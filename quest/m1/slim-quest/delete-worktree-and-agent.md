# [L] Delete quest worktree registry/hooks and quest agent launcher

## Goal

Delete the `quest worktree` registry, disk-reservation, scratch-pruning, and Claude Code worktree-hook interception subsystem (`worktree.ts`, `worktree-hook.ts`, `tracked.ts`) along with the `quest agent` detached multi-harness launcher (`agent.ts`, `limit.ts`), moving the lightweight RAM-bounded coordinator admission check (`admission.ts`) under `quest gate admit` so T3 `delegate_task` and native subagent dispatch keep their workstation memory bound, extracting the shared file-lock and atomic-save helpers imported by kept commands, keeping plain `git worktree add` inside `quest start`, and relying on external host cleanup timers for worktree pruning.

Non-goals: deleting `quest gate` (slimmed via [gate-slot-pool.md](/quest/m1/gate-slot-pool.md)), `packages/cli/src/admission.ts` (moved to `quest gate admit`), `packages/cli/src/job.ts`, or `quest start`'s automatic worktree creation from the default branch.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ keep slimmed `quest gate` (via [gate-slot-pool.md](/quest/m1/gate-slot-pool.md)), delete `quest worktree` registry/hooks (plain `git worktree` + host cleanup timer), and delete `quest agent` (1,659 LOC; use T3 `delegate_task` / harness subagents) (rejected: keeping `quest worktree` and deleting `quest agent` only; keeping all three). Supersedes `quest/m1/windows-prune-hint.md` and amends the 2026-11-08 `quest agent` note in [quest/README.md](/quest/README.md).

- **Extract shared helpers before deleting `worktree.ts`:** move the non-worktree utilities currently imported from `packages/cli/src/worktree.ts` by kept modules (`save`/`saveText` for `review.ts`; `acquire`/`unlock`/`waiting` for `advise.ts`, `tokens.ts`, `telemetry-config.ts`; and any path helper needed by `claims.ts`, `host-runs.ts`, `program.ts`) into a small shared module (e.g. `packages/cli/src/state-io.ts` or alongside `lock.ts`).
- Remove the `quest worktree` and `quest agent` command groups from `packages/cli/src/main.ts` and delete `packages/cli/src/worktree.ts` (1,280 LOC minus extracted lock/save helpers), `packages/cli/src/worktree-hook.ts` (261 LOC), `packages/cli/src/tracked.ts` (442 LOC), `packages/cli/src/agent.ts` (1,659 LOC), and `packages/cli/src/limit.ts` (108 LOC), plus any dead supervision helpers in `packages/cli/src/supervise.ts` no longer called by `quest gate` (keeping `packages/cli/src/job.ts` intact for `quest gate` and Linux peak RSS). Keep `packages/cli/src/admission.ts` (158 LOC) and `test/admission.test.ts` intact and expose it as `quest gate admit` so coordinators keep the RAM-bounded admission guard before T3 `delegate_task` and native subagent dispatch.
- Replace `quest start`'s call into `worktree.ts` with a minimal plain `git worktree add` helper under `.worktrees/` (no registry, disk reservations, or scratch cleanup state).
- Remove `--worktrees`/`--no-worktrees` and Claude `WorktreeCreate`/`WorktreeRemove` hook installation from `quest setup` (`packages/cli/src/hooks.ts`), remove the `agentWait` rule from `packages/cli/src/rules.ts`, remove `quest agent` / `quest worktree` from `runningTasks`, and drop the `agent-agy` direct-launcher dedup path added for `quest agent --harness agy`.
- Update `assets/AGENTS.md`, `assets/CONTEXT.md`, and `assets/skills/` (`run.md`, `yolo.md`) to replace `quest agent admit` with `quest gate admit`, drop `quest agent` (`start`/`resume`/`wait`/`stop`) and `quest worktree remove` references (plain `git worktree remove` where needed), and delete `test/worktree*.test.ts`, `test/agent.test.ts`, `test/limit.test.ts`, `test/tracked.test.ts`.
- Downstream host cleanup (`clean-worktrees.py`) tracked in [kixel-ai/dotfiles#878](https://github.com/kixel-ai/dotfiles/issues/878).
- Verification: `just check` and `just test` pass.

## Required

- [Make the lost-record agent test await its fake instead of the wall clock](/quest/m0/agent-late-thread-race.md) - avoids colliding with the ready PR touching `test/agent.test.ts`
- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - lands the active slot-pool PR before moving `admission.ts` to `quest gate admit`
- [Count delegated and native Antigravity sessions via token-max](/quest/m1/agy-delegated-spend.md) - lands the active `agy` spend PR before removing `agent.ts` direct-launcher dedup
