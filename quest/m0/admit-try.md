# [S] Add non-blocking --try mode to agent admission

## Goal

Add a `--try` flag to `quest agent admit` (or `quest gate admit` once [delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md) lands) that checks host memory and gate queue backlog once, claims one admission slot and exits `0` when room is available, or prints the blocking reason (`memory` or `queue`) to stderr and exits `3` immediately without sleeping so coordinators never block their main turn waiting on admission.

Non-goals: removing the existing blocking `admit` wait (coordinators still launch at most one background waiter when `--try` reports busy), changing the memory/backlog thresholds, or adding detached agent supervision.

## Plan

Decided 2026-12-13 (maintainer, `/quest-plan` after auditing multi-host `/quest-run` transcripts where foreground `quest agent admit` blocked coordinators for 47m–2.7h per run): ✅ add non-blocking `--try` to `admit` paired with a skill rule calling `--try` per dispatch and starting at most one background blocking waiter on busy (rejected: skill-only rewording without a CLI flag, since coordinators ignored the existing background rule >90% of the time; dropping coordinator-side admission and relying on `quest gate` alone, which loses the pre-build RAM bound).

- **Admission core (`packages/cli/src/admission.ts`)**: add a `tryAdmit` (or `tryOnly` option on `admit`) path that runs the same backward-clock normalization, `pendingAgents`, memory check, and `backlogged` check as `admit`.
  - When `reason === null`: publish the new entry to the agents ledger (retrying only on optimistic CAS contention from a concurrent publisher, never sleeping `AGENT_POLL_MS`) and return admitted (`true`).
  - When `reason !== null` (`memory` or `queue`): emit the single-line reason via `deps.notice` (`NOTICES[reason]`) and return busy (`false`) without sleeping or recording a `host-runs` wait duration.
- **CLI wiring (`packages/cli/src/main.ts`, `packages/cli/src/agent.ts` or `packages/cli/src/gate.ts`)**: add `--try` to the `admit` subcommand (`quest agent admit --try`, or `quest gate admit --try` if [kixel-ai/quest#1979](https://github.com/kixel-ai/quest/pull/1979) has already moved it). Exit `0` when admitted, `3` when busy (matching Quest's refused/busy exit convention), `2` on invalid arguments, and `1` on other failures.
- **Docs & tests**: update `--help` and `README.md` examples to stay consistent with `--help`; add unit tests in `test/admission.test.ts` (failing on a broken variant that sleeps or exits `0`/`1` when busy) covering immediate admission, memory-busy exit `3` with no ledger write, queue-backlog-busy exit `3` with no ledger write, and CAS-retry success without sleeping.
- Verification: `just check` and `just test` pass.

## Related

- [Non-blocking /quest-run and /quest-yolo](/quest/m0/async-quest-run.md) - updates coordinator skills to call `admit --try`
- [Delete quest worktree registry/hooks and quest agent launcher](/quest/m1/slim-quest/delete-worktree-and-agent.md) - moves `quest agent admit` to `quest gate admit` ([kixel-ai/quest#1979](https://github.com/kixel-ai/quest/pull/1979)); land against whichever subcommand exists on `main`
