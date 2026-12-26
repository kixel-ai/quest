# [S] Scope [land.generated] failure triggers and suppress drop noise during regeneration

## Goal

Stop `quest-land` from running the single-slot `[land.generated]` generator sandbox on unrelated `failed_checks` drops and eliminate noisy drop comments/alerts on generated-only conflicts that recover automatically, by:

1. Adding optional `on_failure_units` to `[land.generated]` in `quest.toml` (defaulting to **conflicts-only** on `failed_checks` when omitted), so `land-recovery.ts` invokes the generator after a `failed_checks` drop only when the failing job's units match `on_failure_units`.
2. Deferring the PR drop comment and alert while an eligible generated-only conflict is actively regenerating in `land-recovery.ts`, posting the drop notice only if regeneration fails or makes no changes.

Non-goals: moving sandbox execution synchronously into `assemble()` (which would block queue polling), adding new sandbox protocols, or widening `[land.generated]`'s declared-path staging boundary.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ add optional `on_failure_units` to `[land.generated]` (defaulting to conflicts-only when omitted) and keep async regeneration in `land-recovery.ts` while suppressing drop comments/alerts until regeneration fails or produces no changes (rejected: keeping unconditional `failed_checks` regeneration, which wastes 1–2 minutes in the single-slot sandbox on every `js_test`/`rs` failure as observed on [moq-dev/moq#14211](https://github.com/moq-dev/moq/pull/14211), [#14233](https://github.com/moq-dev/moq/pull/14233), [#13966](https://github.com/moq-dev/moq/pull/13966), [#14066](https://github.com/moq-dev/moq/pull/14066); running `[land.generated]` synchronously inside `assemble()`).

Implementation:

- **Manifest schema (`packages/core/src/manifest.ts`)**:
  - Extend `LandGenerated` (`[land.generated]`) with optional `on_failure_units?: string[]` (non-empty strings, no duplicates, validated by `parseQuestManifest` and `quest check`; parsed as `onFailureUnits: string[]`, defaulting to `[]`).
  - Only the base commit's `quest.toml` counts, preserving the existing trust boundary.
- **Scoped failure triggering (`packages/land/src/land-recovery.ts`)**:
  - In `repair()` (`packages/land/src/land-recovery.ts:223`), when `!conflict` (`failed_checks`):
    - Read `onFailureUnits` from the base's `[land.generated]` manifest.
    - If `onFailureUnits.length === 0`, skip `[land.generated]` entirely on `failed_checks` (hand back directly without spinning up the sandbox).
    - If `onFailureUnits.length > 0`, invoke `[land.generated]` only when `removal.jobs` has at least one failing unit matching `onFailureUnits` (and no non-matching failing unit, OR when every failing unit is covered by `onFailureUnits` — check that a multi-unit failure with both a real test failure and a stale lockfile still runs only if appropriate; recommending: run when **every** reported failing unit is in `onFailureUnits` and at least one matched, so an obvious test failure beside a stale lockfile isn't masked or pointlessly regenerated).
  - Keep `conflict === true` behavior unchanged: whenever a merge conflicts solely inside `[land.generated].paths`, run regeneration regardless of `on_failure_units`.
- **Quiet generated-only conflict takeover (`packages/land/src/land-recovery.ts`, `packages/land/src/land-queue.ts`)**:
  - When `removal.reason === "merge_conflict"` and `generation(root, head, base.sha)` succeeds (conflict confined strictly to `[land.generated].paths` and a generator is configured), defer calling `announceDrop()` until recovery resolves:
    - If regeneration succeeds and requeues the PR, skip the initial "removed for `merge_conflict`" comment (posting only the concise requeued status or quiet check update, and raising zero alert).
    - If regeneration fails, makes no changes, or hits a handback/refusal, post the drop/handback comment (with generator output) and alert as before.
- **Docs & tests**:
  - Document `on_failure_units` and quiet generated-conflict recovery in [docs/merge-queue.md](/docs/merge-queue.md) and [docs/ci.md](/docs/ci.md).
  - Add manifest parser tests in `packages/core/test/manifest.test.ts` and recovery tests in `packages/land/test/land-generated.test.ts` / `land-watch-recovery.test.ts` covering: default conflicts-only `failed_checks` skip, matching `on_failure_units` trigger, non-matching unit skip, and quiet generated-only conflict recovery vs failed-generator announcement.
  - Run `just check` and `just test`.

## Related

- [Fix quest-land step-log isolation, add quest test failure digests, and capture non-quest-test units](/quest/m0/land-step-logs-and-failure-digest.md) - ensures failing unit names are reliably parsed for `on_failure_units`
- [Add opt-in sandboxed [land.format] auto-format repair for non-protected PRs](/quest/m0/land-sandboxed-auto-format.md) - shares the `--generator` sandbox and unit-scoped failure trigger pattern
