# [M] Normalize gate command families and stop short jobs from waiting on memory

## Goal

Prevent fast or filtered `quest gate` commands (such as scoped `cargo test -p <crate> <filter>`, `bun test <file>`, or newly varied test invocations) from starting cold with 0 recorded runs, inheriting single-compile `Math.max` peaks, or waiting behind cold default memory reservations and queued heavy-build reservations (103 short runs waited over 5 minutes across 4 days, costing 17.4 hours including 9.5 hours on memory alone, and exact-argv cache fragmentation keeps filtered tests cold across hosts), without weakening OOM protection for memory-heavy builds.

Non-goals: raising Claude Code's 55-minute `BASH_MAX_TIMEOUT_MS` cap (kept under the 1h prompt-cache TTL), adding a detached `quest gate --detach` launcher (rejected in `#1990`), changing CPU pressure admission (`#2411`), or replacing FIFO backfill policy (owned by [bounded backfill](/quest/m0/gate-bounded-backfill.md)).

## Plan

Decided 2026-12-23 (maintainer, `/quest-plan` after an independent two-source brainstorm): ✅ keep the 55m `BASH_MAX_TIMEOUT_MS` cap and drop `quest gate --detach` to avoid 1h prompt-cache misses, attacking the actual wait causes instead — prover lock contention in `kixel-ai/rind#2270` and unseen short commands waiting on gate memory here (rejected: raising `BASH_MAX_TIMEOUT_MS` to 12h; building `quest gate --detach`/`wait`/`logs`).

Expanded 2026-12-24 (maintainer, `/quest-plan` after a live fleet gate audit on `5ca6f8e` showed exact-argv keying in `packages/cli/src/ci/gate-runs.ts:89-93` fragments filtered test history and raw 8-run `Math.max` lets one cold compile poison 7 warm incremental runs): ✅ normalize command-family keys and use recency-weighted / trimmed charge estimation alongside the cold-charge memory fix, with bounded FIFO backfill split into sibling [gate-bounded-backfill.md](/quest/m0/gate-bounded-backfill.md) (rejected: keeping exact-argv keys and raw 8-run `Math.max`).

- First measure from `host_gate_runs` and local gate logs how much of the short-command memory wait came from the unseen command's own cold default charge versus queued callers' reservations ranked ahead (`packages/cli/src/ci/gate.ts:1094`) versus memory pressure >= 10 (`gate.ts:1115`), and target the admission/reserve mechanism that the breakdown supports.
- Keep the exact key `(workContext, command, units ?? null)` in `packages/cli/src/ci/gate-runs.ts` for `quick`, `light`, `deadline`, and warm per-command history (preserving `QUEST_UNITS` so narrow single-package runs never pool with full-workspace runs). Add a normalized command-family fallback key `(workContext, executable, subcommand, crate/package, units ?? null)` (stripping per-test filter arguments and single test file paths while keeping crate/package/target flags and `QUEST_UNITS` intact, and keeping the cold default as the floor for compiling commands lacking crate/package history) **strictly as an initial-charge fallback** when the exact key has zero recorded runs. State and enforce that family fallback history never feeds `quick`, `light`, `deadline`, or backfill runtime estimates.
- In `charge()` (`packages/cli/src/ci/gate-runs.ts`), keep `Math.max` for **memory** (preserving full OOM protection when a base merge triggers a recompile alongside [#2407](https://github.com/kixel-ai/quest/pull/2407)'s runaway cap) and apply recency-weighted / outlier-trimmed estimation **only to CPU**, so one cold recompile peak does not over-reserve CPU across the next 7 warm incremental runs without risking OOM kills.
- Update `docs/gate.md` (`docs/gate.md:77` and `:303`) alongside the implementation to document exact vs normalized command-family fallback keying, CPU-only peak trimming, and cold-charge reservation behavior.
- Add unit tests in `packages/cli/test/gate.test.ts` and `packages/cli/test/gate-runs.test.ts` covering: filtered test variants inheriting initial charge from their normalized family while keeping `QUEST_UNITS` isolated; family history never feeding `quick`, `light`, or `deadline`; an unseen scoped test beside an admitted heavy build and behind a queued heavy caller; an unseen compile with no crate/package history keeping the conservative default; and warm runs trimming a single cold-compile CPU peak while preserving the memory `Math.max`.

## Related

- [#2411](https://github.com/kixel-ai/quest/issues/2411) - CPU pressure holding short commands with little run history
- [Add bounded backfill around blocked heavy gate heads](/quest/m0/gate-bounded-backfill.md) - sibling scheduling quest removing strict FIFO head-of-line blocking behind queued heavy builds
