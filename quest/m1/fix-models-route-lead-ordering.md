# [S] Fix quest models --route --passed lead ordering and slim quest-core experiments

## Goal

Fix `#3111`'s stateless `--passed` ordering bug (`packages/cli/src/commands/models.ts:115-127`)—which misorders skipped `writerStarts` entries (`#3127`) and silently drops skipped Arm B entries during active `WRITER_MODELS` A/B experiments—update documented callers (`packages/cli/assets/AGENTS.md:70`, `docs/routing.md:185-192`, `docs/gate.md:332`, `packages/cli/src/pr/next/action.ts:75`), pass `env` consistently in writer lookup helpers, and move server-only `ENDED_EXPERIMENTS` out of `@kixel-ai/quest-core` while preserving cross-registry experiment-ID uniqueness testing.

Non-goals: changing built-in model ladders, re-enabling writer A/B experiments, or modifying `models.json` schema.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ fix `#3127` and the sibling active-arm `--passed` bug structurally by making `quest models --route` accept an explicit lead entry (refusing/warning when a skipped entry is a split/arm entry with no lead) and updating every documented caller.

- **Explicit lead ordering & fail-closed validation in `quest models --route` (`packages/cli/src/commands/models.ts:115-127`):**
  - Replace the stateless `place()` heuristic (`on(split, entry) ? -1 : rank(entry)`) with an explicit `--lead <harness/model/effort>` option on `quest models --route` only (leaving `quest records route` and emitted `routeCommand` completely unchanged, since emitted `--passed` flags already carry rank order and adding a flag to `routeCommand` would break hosts on older releases).
  - Refuse (or fail loudly) when `quest models --route --passed` names a `writerStarts` or active writer-arm entry and `--lead` is omitted so undocumented/stale callers cannot silently record misordered skips.
  - Update `packages/cli/assets/AGENTS.md:70` and `docs/routing.md:185-192` to pass `--lead` when skipping a start-split or arm entry (noting `packages/cli/assets/AGENTS.md` trips `agent_rules` and requires a maintainer `--pick`).
  - Add unit tests covering skipped `writerStarts` entries (including skipping two split entries), missing `--lead` refusal, and a skipped Arm B writer falling back to Arm A.
- **Pass `env` explicitly & fix docs/comments:**
  - Thread `env` through `questWriters()` and `iterateWriters()` (`packages/cli/src/review/models.ts:207-229`, `packages/cli/src/pr/writers.ts:17`) to match `review.ts:212` and `triage.ts:154`.
  - Update `docs/gate.md:332` (`quest admit --rank` must account for `writerStarts`, not only `quest models <size> --json`'s `writers`) and `packages/cli/src/pr/next/action.ts:75` (mention `writerStarts`).
- **Move `ENDED_EXPERIMENTS` to `packages/server` while keeping ID-uniqueness coverage:**
  - Move `ENDED_EXPERIMENTS` (`packages/core/src/experiments.ts:102-247`, read in production by `packages/server/dashboards/routing.ts:99` and in tests by `packages/server/test/ui.test.ts:679` and `packages/cli/test/experiments.test.ts:75-96`) into `packages/server/` so CLI binaries no longer bundle historical dashboard cohorts.
  - Move the cross-registry experiment-ID uniqueness check (currently in `packages/cli/test/experiments.test.ts:75-96`) into `packages/server/test/` importing both active experiments from `@kixel-ai/quest-core` and `ENDED_EXPERIMENTS` from `packages/server/` so an active experiment can never reuse an ended ID.
- **Governance & verification:**
  - Editing `packages/cli/assets/AGENTS.md` trips `agent_rules` and requires a maintainer `--pick`.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3127](https://github.com/kixel-ai/quest/issues/3127) - Skipped `writerStarts` entries are recorded in the wrong order, and two docs miss the split
