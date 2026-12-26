# [XS] Scope [land.generated] failure triggers to declared on_failure_units

## Goal

Stop `quest-land` from running the single-slot `[land.generated]` generator sandbox on unrelated `failed_checks` drops by adding optional `on_failure_units` to `[land.generated]` in `quest.toml` (defaulting to conflicts-only on `failed_checks` when omitted).

Non-goals: moving sandbox execution synchronously into `assemble()`, suppressing drop comments during recovery, adding new sandbox protocols, or widening `[land.generated]`'s declared-path staging boundary.

## Plan

Decided 2026-12-26 (W8-P7 prune & decide, amending `#2745`): ✅ add optional `on_failure_units` to `[land.generated]` (defaulting to `[]` / conflicts-only on `failed_checks`), running regeneration on `failed_checks` only when `on_failure_units` is non-empty, at least one failing unit was parsed, and **every** reported failing unit appears in `on_failure_units` (so mixed test + lockfile failures hand back directly instead of masking real failures). Dropped the `announceDrop()` comment-suppression state machine as unnecessary recovery complexity (rejected: unconditional `failed_checks` regeneration, which wastes 1–2 min on unrelated `js_test`/`rs` drops; deferring `announceDrop()` state transitions).

Implementation:

- **Manifest schema (`packages/core/src/manifest.ts`)**:
  - Extend `LandGenerated` (`[land.generated]`) with optional `on_failure_units?: string[]` (non-empty strings, no duplicates, validated by `parseQuestManifest` and `quest check`; parsed as `onFailureUnits: string[]`, defaulting to `[]`). Only the base commit's `quest.toml` counts.
- **Scoped failure triggering (`packages/land/src/land-recovery.ts`)**:
  - In `repair()` when `!conflict` (`failed_checks`), read `onFailureUnits` from the base's `[land.generated]` manifest.
  - Skip `[land.generated]` and hand back directly unless `onFailureUnits.length > 0`, `removal.jobs` reported at least one failing unit, and every reported failing unit across all failing jobs is listed in `onFailureUnits`.
  - Keep `conflict === true` unchanged: conflicts confined strictly to `[land.generated].paths` always run regeneration regardless of `on_failure_units`.
- **Docs & tests**:
  - Document `on_failure_units` in [docs/merge-queue.md](/docs/merge-queue.md) and [docs/ci.md](/docs/ci.md).
  - Add manifest parser tests in `packages/core/test/manifest.test.ts` and recovery tests in `packages/land/test/land-generated.test.ts` / `land-watch-recovery.test.ts` covering default conflicts-only skip, all-matching trigger, mixed failing-unit skip, and generated-only conflict regeneration.
  - Run `just check` and `just test`.

## Related

- [Fix quest-land step-log isolation, add quest test failure digests, and capture non-quest-test units](/quest/m0/land-step-logs-and-failure-digest.md) - ensures failing unit names are reliably parsed for `on_failure_units`
