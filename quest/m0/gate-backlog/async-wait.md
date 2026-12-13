# [M] Support background waits and queue status for long quest gate runs

## Goal

Give agents a supported way to run `quest gate` commands whose queue wait plus execution time exceeds Claude Code's 55-minute foreground Bash cap (such as queued `just ci` runs or multi-hour proofs from [gate-learned-deadline.md](/quest/m0/gate-learned-deadline.md)) while preserving exact exit status, cancelling queued or running work on abandonment, preventing double submission, and printing queue position so agents can tell load from a hang.

Non-goals: introducing a detached background daemon or resurrecting `quest agent`'s launcher, or changing `quest gate`'s CPU/memory admission math.

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` of [#1981](https://github.com/kixel-ai/quest/issues/1981)): ✅ give agents a supported background/async wait path for long gated commands and update `assets/CONTEXT.md`'s foreground gating rule accordingly.

- **Prefer harness-native background execution over a detached launcher:** Claude Code's 55-minute `BASH_MAX_TIMEOUT_MS` caps foreground Bash calls (`packages/cli/src/hooks.ts`), whereas background Bash tasks keep their parent shell alive until exit and wake the session on completion, and `packages/cli/src/gate-lifetime.ts`'s `watchParent()` already cancels queued and running commands cleanly if the harness stops or abandons the background task — preserving exact exit codes and avoiding orphaned detached processes or double submission.
- **Update `packages/cli/src/hooks.ts`, `packages/cli/src/rules.ts`, and `assets/CONTEXT.md`:**
  - Update `rules.ts`'s `runningTasks` (`Stop` / `SubagentStop` hook) so attended `Stop` stops blocking on background `quest gate` commands (matching `quest wait`, updating `rules.ts`'s comment that assumed gates are always short) so an attended session can background a long gated build and wake when it finishes, while subagent and headless `SubagentStop`/`Stop` keep blocking on background `quest gate` commands so they are never abandoned.
  - Update `assets/CONTEXT.md` (and `docs/context.md` if generated/mirrored) to state when agents may run long `quest gate <command>` calls in the background and wait on their harness task rather than hitting foreground command caps, without piping or platform timeouts.
  - Verify against a real Claude Code / harness background Bash task that a >55m or long-queued `quest gate` preserves its exact exit code and tears down its queued/running scope immediately when the background task is stopped.
- **Queue position and progress on stderr (`packages/cli/src/gate.ts`):**
  - When a caller waits in `admit()`, include concise queue status on stderr (e.g. queue position and count of running/queued entries, plus periodic updates when position advances or wait reason changes) so an agent or coordinator can distinguish normal queue drain from a hang without polling.
- **Verification:** add tests in `test/gate.test.ts` and `test/hooks.test.ts` (and `test/rules.test.ts`) covering:
  - queue-position stderr output while waiting and updates when earlier entries release;
  - parent exit / cancellation during both queued wait and active execution cleanly removes the ledger entry and kills descendants without leaving orphans;
  - `Stop` and `SubagentStop` hook behavior for background `quest gate` commands in attended vs subagent/headless turns;
  - `just check` and `just test` pass.

## Related

- [#1981](https://github.com/kixel-ai/quest/issues/1981) - closed by [the epic README](/quest/m0/gate-backlog/README.md)
- [Size quest gate default deadline from recent successful run times](/quest/m0/gate-learned-deadline.md) - raises `quest gate`'s own execution deadline for long commands once admitted
