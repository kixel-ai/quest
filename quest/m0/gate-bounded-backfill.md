# [M] Add bounded backfill around blocked heavy gate heads

## Goal

Eliminate strict FIFO head-of-line blocking in `quest gate` where a single queued heavy build (`just ci` needing ~9–13 GiB / many cores) stalls every modest test command behind it (~80 agent-hours/week of `queue` + `memory` waits on workstations alone even after [#2409](https://github.com/kixel-ai/quest/pull/2409) and [#2413](https://github.com/kixel-ai/quest/pull/2413)), while guaranteeing the blocked heavy head cannot starve and the host stays within its CPU and memory budgets.

Non-goals: changing command-family charge estimation (owned by [gate-short-job-memory.md](/quest/m0/gate-short-job-memory.md)), removing OOM protection, or dropping `QUEST_GATE_STAGE=finish` / `QUEST_GATE_PRIORITY=1` ordering.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after live `v_host_gate_runs` telemetry on `5ca6f8e` showed 500 MiB–2 GiB commands such as `cargo test`, `python3`, and scoped test scripts waiting 30–60 min behind queued `just ci` runs because `gate.ts:948` and `gate.ts:1094` allow only proven `light` commands `<=512 MiB` / `<=1 CPU` / `<10s` to backfill): ✅ replace binary `light`-only backfill in `packages/cli/src/ci/gate.ts` with EASY-style bounded backfill that lets any queued command fitting current idle CPU and memory run ahead of a blocked head when its estimated runtime fits within the head's expected shadow (rejected: keeping binary `light`-only FIFO backfill).

Implementation:

- Record each admitted command's expected runtime (`ms` from its **exact-command** `(workContext, command, units ?? null)` history, or `null` when it has no exact-command runs) on its ledger entry in `packages/cli/src/ci/gate.ts` so queued callers can compute when currently running commands are expected to free enough CPU/memory for the blocked head (the head's shadow time).
- Extend `room()` and memory admission in `packages/cli/src/ci/gate.ts` (`:948` and `:1094`) so a non-head caller with recorded **exact-command** runtime history (never family-only fallback history, so an unseen full-crate suite can never inherit a filtered single-test runtime) may backfill when:
  - The head of the queue cannot start right now against the currently running heavy admissions (blocked on CPU or memory).
  - The backfilling caller's CPU and memory charges fit in the host's currently available headroom (accounting for ramping admissions and tmpfs caps, without adding the blocked head's unstartable reservation onto the backfiller).
  - Its exact-command estimated runtime fits inside the head's expected shadow (the earliest time running heavy work finishes freeing room for the head) — or, when the head is blocked on non-gate host memory with no running heavy shadow, bounded to short jobs so the head cannot be delayed indefinitely.
  - Backfilled jobs never starve the head: once the head's shadow expires (or when no heavy job is running to block it), backfill stops until the head admits.
- Keep `light` backfill behavior intact for proven `<10s` / `<=1 CPU` / `<=512 MiB` commands, and treat both cold commands and commands with only family-fallback history as non-backfillable so an unmeasured compile or full test suite cannot delay a blocked head past its shadow.
- Update `docs/gate.md` to explain bounded backfill and anti-starvation guarantees.
- Add deterministic clock-injected tests in `packages/cli/test/gate.test.ts` covering: a 1 GiB / 15s test with exact-command history backfilling beside a running 120s build while a 12 GiB `just ci` waits at the head; a 90s job refused backfill when it would push past the head's shadow; cold and family-only-history commands staying in FIFO order (e.g. full `cargo test -p core` refused backfill even when `cargo test -p core parse_one` ran in 15s); and proving the blocked head admits immediately once running heavy work releases.

## Related

- [Normalize gate command families and stop short jobs from waiting on memory](/quest/m0/gate-short-job-memory.md) - sibling gate quest (family fallback applies only to initial charge, never to backfill runtime estimates)
