# [S] Retry disk-full bump gates instead of failing them

## Goal

`quest land`'s bump watcher (`packages/cli/src/land-bump.ts`) treats a gate run that confirmably ran out of disk as a host fault: the bump stays `checking` and its same head is re-gated after a bounded, persisted backoff, rather than being marked terminal `failed` with a "landed pre-push gate ... failed" comment on the PR. A maintainer can also re-gate an already-`failed` target on its exact head without pushing a new one.

Non-goals: retrying every nonzero hook exit, retrying ambiguous failures (they stay terminal), resetting all failed targets at once, and host-side disk detection or cleanup, which https://github.com/kixel-ai/dotfiles/issues/730 owns.

## Plan

Decided 2026-12-08 (maintainer, /quest-import of https://github.com/kixel-ai/quest/issues/1618): ✅ plan in m1 at [S], folding in the issue's audit comment (rejected: close; making every nonzero exit retryable; resetting all failures).

- Classify at the point `gate` already separates the launcher's own faults (`wrapperError`) from hook verdicts, but return a typed host-fault result to `settle` instead of throwing: a throw skips `bumpPass`'s save, so it could never persist an attempt count or backoff. `settle` keeps the record `checking` with updated retry fields, and `bumpPass` saves it as it saves any settled record.
- Confirmed means the run's exit is nonzero and either its log tail carries an out-of-space signature (`No space left on device`, `ENOSPC`, `os error 28`) or the gate directory's filesystem is below the free-space floor when the exit is read (the log shares that filesystem, so a full disk can swallow the hook's last lines). Anything else nonzero, including a timeout (124), stays a terminal verdict.
- Before launching a gate, check that filesystem's free space against the floor and defer the launch (no verdict, no comment) while it is short, counting each deferral as a host-fault attempt so a host that stays full still ends in `failed`. Reuse the free-disk helper of https://github.com/kixel-ai/quest/pull/1608 if it has landed by then; that PR's floor guards worktree creation, not bump gate checkouts, so it doesn't cover this. https://github.com/kixel-ai/quest/pull/1604 rewrites `quest gate`'s slot pool, a separate path from this credential-free launcher, so it needs no coordination.
- Persist the retry in the bump's `bump.json` record (attempt count and next-attempt time) so restarts keep the backoff. Back off exponentially from one daemon pass, and after a bounded number of host-fault attempts mark the bump `failed`, naming the repeated host fault in its comment. Before each retry, recheck that the PR's head still equals the recorded head; a changed head drops the pending retry and never receives the old run's verdict.
- The daemon holds its state directory's lock for its whole life (`startDaemon` in `land-daemon.ts`) and each pass saves its whole in-memory `bump.json`, so nothing else may write that file while it runs. A re-gate is therefore a request the command drops beside the state (one file per target, PR, and full head SHA), and the watcher applies it at the start of a pass: only when the target's bump is `failed` for the source's current release, and its recorded head and the PR's live head both equal the requested SHA. The watcher then resets it to `checking` with fresh retry fields, deletes the request, and reports a rejected request (superseded release, other head, not failed) in its output instead.
- Tests in `test/land-bump.test.ts`: a disk-full run on a recovered host re-gates the same head without a push and lands on a pass; a real hook failure stays terminal `failed`; a head changed during backoff gets no stale verdict; the backoff survives a restart; a host that stays full ends `failed` after the bound; and a re-gate request is applied for the exact head and rejected for a mismatched head or a superseded release.

## Waiting

- Maintainer: What command should a maintainer run to re-gate a bump target already marked `failed` on its exact head (for example the bumps marked failed by the 2026-12-06 disk-full incident)? It only drops a request file in the land daemon's state directory, since the running daemon holds that directory's lock; the watcher validates and applies it on its next pass (current release, `failed`, recorded and live head both equal the SHA), so the command works whether or not the daemon runs.
  - `quest land regate <owner/repo> <pr> <sha>` (Recommended) - a one-shot subcommand beside `land fix` and `land watch`, so the daemon's flags stay about running it
  - `quest land watch --bump --regate <owner/repo>#<pr>@<sha>` - keeps everything under `watch`, but a one-shot request then shares flags with the long-running daemon

## Related

- [dotfiles#730](https://github.com/kixel-ai/dotfiles/issues/730) - host-side disk exhaustion detection on the gate hosts
- [Gate slot pool](/quest/m1/gate-slot-pool.md) - rewrites `quest gate`'s admission, separate from the bump launcher
- [Worktree hygiene](/quest/m1/worktree-hygiene-bulk-start.md) - adds a worktree free-disk floor whose helper the preflight can reuse

## Closes

- [#1618](https://github.com/kixel-ai/quest/issues/1618)
