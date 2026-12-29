# [S] Expand missing parents and wait peers via targeted token-max queries

## Goal

Expand missing `s.parent` ancestors and `wait.sessions` peers via targeted `token-max sessions --session` queries in `packages/cli/src/telemetry/send.ts` so full-host unfiltered `token-max` scans only run when a session in a deleted checkout still requires folder-mate repository borrowing.

Non-goals: changing `token-max`'s CLI flags or JSON schema, removing the deleted-checkout folder-mate fallback, or restoring per-gate cgroup CPU telemetry (tracked in [/quest/m0/restore-gate-cgroup-cpu-telemetry.md](/quest/m0/restore-gate-cgroup-cpu-telemetry.md)).

## Plan

Verified in `packages/cli/src/telemetry/send.ts` (lines 588-643) and `packages/cli/src/telemetry/sessions.ts` (lines 127-140, 275-310):

- `runTokenMax` in `packages/cli/src/telemetry/sessions.ts` already accepts `{ roots: readonly string[] }` and passes `--session <id> ... --descendants`.
- `sendTo()` in `packages/cli/src/telemetry/send.ts` currently falls back to a full unfiltered `deps.sessions(catalog, new Date(since))` scan whenever any listed session has a missing `s.parent` or any matching `wait` has a peer not in `selected`, even though those session IDs are already known and can be fetched via targeted `--session` queries.

Implementation details:

- **`packages/cli/src/telemetry/send.ts` (`sendTo`):**
  - After the initial targeted `deps.sessions(catalog, new Date(since), { roots })`, run a bounded expansion loop (small iteration cap plus a seen-ID set to prevent cycles or repeated lookups for absent sessions):
    - Collect missing `s.parent` IDs from `listed` where `s.parent !== null && !selected.has(`${s.harness}\0${s.parent}`)` and not yet requested.
    - Collect missing `wait.sessions` IDs from `waits` where `wait.sessions.some(included)` and a peer `{ harness, session }` is not in `selected` and not yet requested.
    - Call `deps.sessions(catalog, new Date(since), { roots: extra })`, merge returned sessions into `listed` and `selected` (deduplicating by `${s.harness}\0${s.id}`), and repeat until no new IDs remain or the cap is reached.
    - If a targeted expansion call throws (other than `Interrupted`), preserve `fallbackGroups` failure attribution so only the affected groups fail and are dropped from `groups`, leaving unaffected groups intact.
  - Restrict the unfiltered `deps.sessions(catalog, new Date(since))` fallback (`needsFallback`) strictly to sessions in `listed` that still require deleted-checkout folder-mate repository borrowing: `s.cwd !== null && ownRepositories(s, (h, id) => readStarted(deps.env, h, id)) === null`, preserving `fallbackGroups` failure attribution if that fallback fails.
- **Verification (`packages/cli/test/send-sessions.test.ts` lines 224-300, `packages/cli/test/send-failures.test.ts`):**
  - Assert targeted-only `deps.sessions` calls (zero unfiltered full-host scans) for missing parents (including multi-hop ancestor chains) and cross-harness `wait.sessions` peers.
  - Assert cycle and absent-ID safety (the expansion loop terminates cleanly without looping).
  - Assert failure attribution when a targeted expansion call fails (only affected groups fail; unaffected groups still send).
  - Assert the unfiltered full-host fallback still runs strictly for deleted-checkout folder-mate borrowing.
  - Run `just check` and `just test`.

Scope split for [#2908](https://github.com/kixel-ai/quest/issues/2908):

- Sub-claim 2 (per-gate cgroup CPU and peak memory telemetry) is split into [/quest/m0/restore-gate-cgroup-cpu-telemetry.md](/quest/m0/restore-gate-cgroup-cpu-telemetry.md).
- Sub-claim 3a (bound test workers and gate leases) is covered by /quest/m0/ci/bound-quest-test-workers.md and `docs/spikes/gate-lease-and-memory-profiler.md`.
- Sub-claim 3b (host-side follow-up) is tracked in [kixel-ai/dotfiles#1980](https://github.com/kixel-ai/dotfiles/issues/1980).

## Closes

- [#2908](https://github.com/kixel-ai/quest/issues/2908)

## Related

- [/quest/m0/restore-gate-cgroup-cpu-telemetry.md](/quest/m0/restore-gate-cgroup-cpu-telemetry.md) - restores per-gate Linux cgroup CPU and peak memory telemetry from #2908
- [kixel-ai/dotfiles#1980](https://github.com/kixel-ai/dotfiles/issues/1980) - cross-repo host follow-up for #2908
