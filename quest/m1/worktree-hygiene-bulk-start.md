# [M] Auto-prune worktrees, enforce disk floor, trust mise, and add bulk quest start

## Goal

Prevent agent hosts from filling disk and remove manual bash-loop glue by auto-pruning clean released/merged `quest`-managed worktrees before creating new ones (with an explicit `quest worktree prune --all` opt-in for external merged worktrees), enforcing a free-disk floor before creating worktrees, auto-trusting `mise.toml` in newly created worktrees, and supporting native bulk quest dispatch in `quest agent start`.

Non-goals: deleting dirty or active worktrees, automatically removing external/T3-managed worktrees without `--all`, or managing per-host filesystem quotas (tracked in the host-configuration repository).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing agent workstations at 89% to 96% disk with 100 to 150 worktrees, untrusted `mise.toml` failures in fresh worktrees, and `quest-run` hand-rolling a bash loop to dispatch 33 quests):

- ✅ Auto-prune clean released/merged `quest`-managed worktrees automatically and keep external (e.g. T3) clean merged worktrees opt-in behind `quest worktree prune --all` (rejected: auto-pruning external T3 worktrees implicitly; skipping auto-pruning entirely).

Implementation notes:

1. **Auto-pruning & free-disk floor (`packages/cli/src/worktree.ts`):**
   - Before admitting a new worktree, automatically reclaim any `quest`-registered worktree that has no live supervised runs, is clean (`git status --porcelain` empty and no unpushed commits), and whose branch is merged into the default branch or deleted upstream.
   - Enforce a clear free-disk safety floor (e.g., fail loud with actionable reclaimed/free bytes if free space after pruning still falls below reserve + safety margin) so batch runs never push a host to `ENOSPC`.
   - Add `quest worktree prune [--all]`: by default prunes clean idle/merged `quest`-managed worktrees; with `--all`, also prunes clean, process-free external Git worktrees of the same repository whose branch is already merged into the base.
2. **Automatic `mise trust` (`packages/cli/src/worktree.ts`, `packages/cli/src/mise.ts`):**
   - When `quest worktree create` creates a checkout containing `mise.toml` and `mise` is installed on PATH, run `mise trust` on that checkout (or `mise trust -q <path>`) so shimmed tools (`python3`, `bun`, etc.) work immediately without failing on untrusted config.
3. **Native bulk quest dispatch (`packages/cli/src/agent.ts`, `packages/cli/src/main.ts`, `assets/skills/run.md`):**
   - Extend `quest agent start` (or add a batch mode) to accept multiple quest paths or a milestone filter, creating worktrees and queuing turns in finish-first / milestone order while respecting host admission and the free-disk floor so `quest-run` does not hand-roll shell loops.
4. **Tests:**
   - Add tests in `test/worktree.run.test.ts` and `test/agent.test.ts` covering auto-pruning clean merged vs preserving dirty/unpushed/active worktrees, `--all` opt-in for external worktrees, free-disk floor refusal, `mise trust` invocation when `mise.toml` exists, and bulk dispatch ordering.
