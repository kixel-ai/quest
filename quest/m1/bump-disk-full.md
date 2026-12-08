# [S] Retry disk-full bump gates instead of failing them

## Goal

`quest land`'s bump watcher (`packages/cli/src/land-bump.ts`) treats a gate run that confirmably ran out of disk as a host fault: the bump stays `checking` and its same head is re-gated after a bounded, persisted backoff, rather than being marked terminal `failed` with a "landed pre-push gate ... failed" comment on the PR. A maintainer can also re-gate an already-`failed` target on its exact head without pushing a new one.

Non-goals: retrying every nonzero hook exit, retrying ambiguous failures (they stay terminal), resetting all failed targets at once, and host-side disk detection or cleanup, which https://github.com/kixel-ai/dotfiles/issues/730 owns.

## Plan

Decided 2026-12-08 (maintainer, /quest-import of https://github.com/kixel-ai/quest/issues/1618): ✅ plan in m1 at [S], folding in the issue's audit comment (rejected: close; making every nonzero exit retryable; resetting all failures).

- Reuse `gate`'s existing launcher-fault channel: today a launcher fault drops the gate and throws, so the pass reports it and retries without a verdict. A confirmed disk-full run joins that channel as a typed host fault instead of returning a verdict to `settle`'s `fail`.
- Confirmed means the run's exit is nonzero and its log tail carries an out-of-space signature (`No space left on device`, `ENOSPC`, `os error 28`). Anything else nonzero, including a timeout (124), stays a terminal verdict.
- Before launching a gate, check the gate directory's filesystem for free-space headroom and defer the launch (no verdict, no comment) while it is short, so a full host doesn't burn a run. Reuse the free-disk helper of https://github.com/kixel-ai/quest/pull/1608 if it has landed by then; that PR's floor guards worktree creation, not bump gate checkouts, so it doesn't cover this. https://github.com/kixel-ai/quest/pull/1604 rewrites `quest gate`'s slot pool, a separate path from this credential-free launcher, so it needs no coordination.
- Persist the retry in the bump's `bump.json` record (attempt count and next-attempt time) so restarts keep the backoff. Back off exponentially from one daemon pass, and after a bounded number of host-fault attempts mark the bump `failed`, naming the repeated host fault in its comment. Before each retry, recheck that the PR's head still equals the recorded head; a changed head drops the pending retry and never receives the old run's verdict.
- Tests in `test/land-bump.test.ts`: a disk-full run on a recovered host re-gates the same head without a push and lands on a pass; a real hook failure stays terminal `failed`; a head changed during backoff gets no stale verdict; the backoff survives a restart; and the exact-head re-gate refuses a mismatched head.

## Waiting

- Maintainer: How should a maintainer re-gate a bump target already marked `failed` on its exact head (for example the bumps marked failed by the 2026-12-06 disk-full incident)? The command checks that the recorded head and the PR's current head both equal the given SHA, then flips the target's `bump.json` record back to `checking` under the state lock so the next pass runs the gate again.
  - `quest land regate <owner/repo> <pr> <sha>` (Recommended) - a one-shot subcommand beside `land fix` and `land watch`, usable while the daemon runs
  - `quest land watch --bump --regate <owner/repo>#<pr>@<sha>` - keeps everything on the watcher, but mixes a one-shot edit into the daemon's flags

## Related

- [dotfiles#730](https://github.com/kixel-ai/dotfiles/issues/730) - host-side disk exhaustion detection on the gate hosts
- [Gate slot pool](/quest/m1/gate-slot-pool.md) - rewrites `quest gate`'s admission, separate from the bump launcher
- [Worktree hygiene](/quest/m1/worktree-hygiene-bulk-start.md) - adds a worktree free-disk floor whose helper the preflight can reuse

## Closes

- [#1618](https://github.com/kixel-ai/quest/issues/1618)
