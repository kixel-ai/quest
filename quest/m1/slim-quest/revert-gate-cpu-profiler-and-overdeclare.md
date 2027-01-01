# [S] Revert learned gate CPU profiler and oversized reservation notice

## Goal

Revert PR `#3045` (`8b6be7487`, learned sustained peak CPU reservations) and PR `#3098` (`ed29989b0`, oversized reservation advisory notice), removing the third gate SQLite database (`cpu-profiles-v1`), sibling reservation mutation, and `observedPeak*` supervision plumbing while keeping `#2991` memory profiles and `#3060`'s `committedMemory` and supervision drain fixes intact.

Non-goals: reverting `#2991` memory profiles, reverting `#3060` (`committedMemory`, process-group drain, legacy cache cleanup), or reverting `#3047` (ungated `review`/`check`/`wait`).

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit): ✅ revert `#3045` and `#3098` while keeping `#2991` memory profiles and `#3060` `committedMemory` — `#3045` adds a third Linux-systemd-254+-only SQLite DB that never learns on quiet hosts due to the `grantedWorkers > baseline` guard, and `#3098` is an inconsistent cosmetic nag (0-run CPU history vs 3-run memory history, 5s gate skipping 4s 32G memory hogs) (rejected: keeping `#3045` and fixing quiet-host learning; keeping both with targeted patches).

- **Revert `#3098` (`ed29989b0`):**
  - Remove `oversized()` and the `advise` branch from `packages/cli/src/ci/gate.ts`, `MemoryProfile.recorded()` from `packages/cli/src/ci/memory-profile.ts`, `observedPeak*` / `ran` / `grantedWorkers` advisory plumbing from `packages/cli/src/sys/supervise.ts` and `gate.ts`, and associated docs/tests.
- **Revert `#3045` (`8b6be7487`):**
  - Delete `packages/cli/src/ci/cpu-profile.ts` and its tests (`cpu-profile.test.ts` / CPU-learning cases in `gate-*.test.ts` and `test-*.test.ts`).
  - Remove `CpuProfiles`, `LIGHT_BACKFILL_CPUS`, `CpuWindow`, `learnedCpus`, `predictCpus`, and queued sibling `learnedCpus`/`cpus` mutation from `packages/cli/src/ci/gate.ts`, `packages/cli/src/ci/test.ts`, and `packages/cli/src/sys/supervise.ts`.
  - Keep `#2991`'s `MemoryProfile` (`profiles-v1-*.sqlite`) and `#3060`'s `committedMemory` accounting, process-group drain, and `removeSqliteLegacyAsides` untouched.
  - Update `docs/gate.md` to remove learned CPU reservations and oversized-reservation notices.
- **Verification:**
  - Record `#3045` and `#3098` in `## Caused by` (`low` severity — over-engineered gate profiler with quiet-host learning paradox and inconsistent advisory).
  - Run `just gate`.
