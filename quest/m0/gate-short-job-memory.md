# [S] Stop unseen short commands from waiting on gate memory

## Goal

Prevent fast, unseen `quest gate` commands (`<60s` runtime, such as newly filtered tests or scoped checks) from waiting behind cold default memory reservations or queued heavy-build reservations (103 short runs waited over 5 minutes across 4 days, costing 17.4 hours including 9.5 hours on memory alone), without weakening OOM protection for memory-heavy builds.

Non-goals: raising Claude Code's 55-minute `BASH_MAX_TIMEOUT_MS` cap (kept under the 1h prompt-cache TTL), adding a detached `quest gate --detach` launcher (rejected in `#1990`), or changing CPU pressure admission (`#2411`).

## Plan

Decided 2026-12-23 (maintainer, `/quest-plan` after an independent two-source brainstorm): ✅ keep the 55m `BASH_MAX_TIMEOUT_MS` cap and drop `quest gate --detach` to avoid 1h prompt-cache misses, attacking the actual wait causes instead — prover lock contention in `kixel-ai/rind#2270` and unseen short commands waiting on gate memory here (rejected: raising `BASH_MAX_TIMEOUT_MS` to 12h; building `quest gate --detach`/`wait`/`logs`).

- First measure from `host_gate_runs` and local gate logs how much of the 9.5 hours of short-command memory waits came from the unseen command's own cold 4 GiB default charge versus queued callers' reservations ranked ahead (`packages/cli/src/ci/gate.ts:1094`) versus memory pressure >= 10 (`gate.ts:1115`), and target the admission/reserve mechanism that the breakdown supports.
- For cold-charge estimation, key any family fallback on `(repository, subcommand, crate/package)` (never pooling a light crate's warm `cargo test -p small` history with an unseen `cargo test -p huge` compile, and keeping the cold default as the floor for compiling commands that lack crate/package history). State and enforce that the fallback changes only the initial memory charge and never feeds `quick`, `light`, or `deadline`, while keeping the runaway OOM/SIGKILL cap (`#2407`) and immediate per-command history updates.
- Update `docs/gate.md` (`docs/gate.md:77` and `:303`) alongside the implementation to document the new cold-charge / reservation behavior.
- Add unit tests in `packages/cli/test/gate.test.ts` covering an unseen scoped test command both beside an already-admitted heavy build and behind a heavy caller queued ahead waiting for memory, plus confirming an unseen compile with no crate/package history keeps the conservative default.

## Related

- [#2411](https://github.com/kixel-ai/quest/issues/2411) - CPU pressure holding short commands with little run history
