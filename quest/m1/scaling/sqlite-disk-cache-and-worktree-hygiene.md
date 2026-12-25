# [M] Move diskResponseCache to bun:sqlite WAL, reduce Line gate polling contention, and run git maintenance

## Goal

Eliminate host-wide filesystem thrash across 50–200 concurrent worktrees: replace flat-file `readdir`/`stat` sweeps in `diskResponseCache` with O(1) indexed `bun:sqlite` WAL storage, eliminate `Line` gate polling and `take()` spin amplification, and trigger automatic `git maintenance` on shared main repositories.

Non-goals: introducing a persistent host background daemon, migrating `Line` gate tickets into SQLite, automatic deletion of user checkouts/worktrees (preserving `docs/quest-log.md`'s rule that Quest does not prune checkouts), or duplicating `admit` reservation decay (tracked in `/quest/m0/reliability/admit-pending-decay.md`).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` scaling audit): ✅ move `diskResponseCache` to built-in `bun:sqlite` WAL (256–512 MiB, O(1) LRU) and tune flat-file `Line` gate tickets with jittered backoff plus a `take()` spin fix (rejected: moving `Line` tickets into SQLite while gate PRs are active; keeping flat-file `diskResponseCache`).

Implementation:

- **`bun:sqlite` WAL HTTP response cache (`packages/cli/src/sys/disk-cache.ts`, `packages/cli/src/sys/response-cache.ts`)**:
  - Replace the 64 MiB flat-file directory in `diskResponseCache` with a single SQLite database (`~/.cache/quest/github.sqlite`) opened via built-in `bun:sqlite` in `WAL` mode (`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000`), keyed by cache hash with `accessed_at` and `size_bytes` indexes.
  - Raise the default host budget to 256–512 MiB (configurable/injectable for tests) and perform O(1) lookup, `accessed_at` touch, and indexed oldest-entry eviction inside a transaction—eliminating the per-process `summed === undefined` full `readdir`+`stat` sweep and concurrent unlink races. Clean up legacy flat cache files lazily or on first open (pre-production: no compatibility shim needed).
- **Tune `Line` gate ticket polling & `take()` contention (`packages/cli/src/ci/gate.ts`)**:
  - Replace fixed 250ms polling in `admit()` with adaptive jittered backoff (`250ms` when `ahead <= 1`, scaling up to `2s` when deeper in the queue, or waking early via `fs.watch` on the ticket directory) so 50–200 waiting commands do not generate tens of thousands of `readdir`/`readFile`/`/proc` opens per second.
  - Reduce `Line.take()` livelock under simultaneous bursts by spacing/randomizing retries on `EEXIST` and out-of-order placement so concurrent callers converge cleanly.
- **Periodic `git maintenance` (`packages/cli/src/telemetry/flush.ts`)**:
  - Run `git worktree prune` (stale metadata only, never deleting live worktree directories) and `git maintenance run --auto` on the main repository during periodic `quest records flush` passes (at most daily per repo) so shared `.git` packed-refs, commit-graph, and object packs stay fast across many worktrees without violating `docs/quest-log.md`'s rule against removing user checkouts.
- **Verification**:
  - Add concurrent multi-process stress tests in `packages/cli/test/` verifying `bun:sqlite` `diskResponseCache` atomic LRU eviction, `busy_timeout` contention safety, and zero corruption under parallel readers/writers; unit tests for `Line` jittered backoff and bursty `take()` convergence; and tests verifying periodic `git worktree prune` + `git maintenance run --auto` runs at most daily without removing any worktree directory.
  - Run `just check` and `just test`.
