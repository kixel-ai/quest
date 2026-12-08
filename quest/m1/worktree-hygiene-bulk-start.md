# [M] Auto-prune worktrees, enforce disk floor, trust safe mise configs, and add bulk quest start

## Goal

Prevent agent hosts from filling disk and remove manual bash-loop glue by auto-pruning idle, released, session-free `quest`-managed worktrees via `Worktrees.remove(id, merged)` before creating new ones (with an explicit `quest worktree prune --all` opt-in for external merged worktrees), enforcing a free-disk floor before creating worktrees, auto-trusting `mise.toml` only when it matches the trusted base branch's copy, and supporting native bulk quest dispatch in `quest agent start`.

Non-goals: deleting dirty, active, or live-session worktrees, automatically removing external/T3-managed worktrees without `--all`, auto-trusting PR-modified or contributor-controlled `mise.toml` files, or managing per-host filesystem quotas (tracked in the host-configuration repository).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing agent workstations at 89% to 96% disk with 100 to 150 worktrees, untrusted `mise.toml` failures in fresh worktrees, and `quest-run` hand-rolling a bash loop to dispatch 33 quests):

- ✅ Auto-prune idle released `quest`-managed worktrees automatically and keep external (e.g. T3) clean merged worktrees opt-in behind `quest worktree prune --all` (rejected: auto-pruning external T3 worktrees implicitly; skipping auto-pruning entirely).

Implementation notes:

1. **Auto-pruning & free-disk floor (`packages/cli/src/worktree.ts`):**
   - Before admitting a new worktree, inspect `quest`-registered records whose `phase === "released"`, with zero live supervised runs and zero attached live Claude sessions (`record.sessions` holding no `true` entries), rechecking eligibility under `this.locked(...)`.
   - Delegate removal to the existing `Worktrees.remove(id, merged)` (`worktree.ts:767`) with the forge's `Merged` check so squash-merged PRs whose remote branches were deleted are actually reclaimed while closed-unmerged or dirty worktrees are preserved safely.
   - Enforce a clear free-disk safety floor (failing loud with reclaimed/free bytes if free space after pruning still falls below reserve + safety margin) so batch runs never push a host to `ENOSPC`.
   - Add `quest worktree prune [--all]`: by default prunes eligible idle released `quest`-managed worktrees via `Worktrees.remove(id, merged)`; with `--all`, also prunes clean, process-free external Git worktrees of the same repository whose branch/commits pass the same clean + `Merged` preservation check.
2. **Base-verified `mise trust` (`packages/cli/src/worktree.ts`, `packages/cli/src/mise.ts`):**
   - Never run bare `mise trust` on a checkout (`Worktrees.create` also checks out contributor PR heads, where `_.source`, hooks, or tasks in `mise.toml` or a higher-precedence `mise.local.toml` would execute untrusted code on the first shimmed command).
   - Auto-run `mise trust <worktree>/mise.toml` (passing the explicit path to the verified regular file, refusing symlinks and never trusting `mise.local.toml` or other config files) when `mise` is installed and `mise.toml` exists **only** when the checkout's `mise.toml` (and `mise.lock` if present) blob SHA is byte-identical to the trusted base branch's (`origin/<default-branch>`) copy; otherwise leave it untrusted.
3. **Native bulk quest dispatch (`packages/cli/src/agent.ts`, `packages/cli/src/main.ts`, `assets/skills/run.md`):**
   - Extend `quest agent start` to accept multiple quest paths or a milestone filter, creating worktrees and queuing turns in milestone order while respecting host admission and the free-disk floor so `quest-run` does not hand-roll shell loops.
4. **Tests:**
   - Add tests in `test/worktree.run.test.ts` and `test/agent.test.ts` covering squash-merged reclamation via `Worktrees.remove(id, merged)`, preserving live attached Claude sessions (`sessions: { ...: true }`) and dirty/unmerged checkouts, `--all` opt-in for external worktrees, free-disk floor refusal, `mise trust` running only when `mise.toml` matches the base blob (and refusing PR-modified `mise.toml`), and bulk dispatch ordering.
