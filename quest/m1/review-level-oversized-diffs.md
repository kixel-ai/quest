# [S] Raise or flag review level when a diff outgrows its size label

## Goal

Detect when a PR's committed non-generated diff (measured against the review merge base in `packages/cli/src/review.ts`, excluding lockfiles and generated files) exceeds a data-calibrated threshold for its planned `## Models` size label, and apply the escalation policy settled in `## Waiting` so oversized `S`/`M` diffs receive stronger review or get split.

Non-goals: allowing diff-size exclusions to weaken path-based risk floors (`ALWAYS_HIGH`, `RISK.md`, `INSTRUCTIONS`), or hard-coding arbitrary thresholds without checking `quest usage` breakage data.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1607](https://github.com/kixel-ai/quest/issues/1607)): ✅ plan in `m1`, with the exact escalation behavior settled via `## Waiting` before implementation.

Verified on `main`:

- `packages/cli/src/review.ts:3901-4055` (`levelAt`) derives the review level solely from `## Models` size, risk tier, and `±1` exploration (clamped to `XS`..`XL` since [kixel-ai/quest#1599](https://github.com/kixel-ai/quest/pull/1599)), ignoring actual diff line count.
- Across 341 PRs merged Nov 20 to Dec 1, diffs over 600 changed lines were 19% of PRs (65/341) but accounted for 17 of 28 culprits (61%), and 56 of those 65 were labeled `S` or `M`.

Implementation notes:

- Calibrate the per-size line-count threshold(s) from `quest usage` / merged-PR breakage data and document the derivation and extra review load in `## Validation`.
- Measure the committed diff from the same trusted merge base `quest review` already reviews, excluding lockfiles and generated files (e.g., `bun.lock`, `Cargo.lock`, `flake.lock`, `mise.lock`, `uv.lock`, and gitattributes-marked generated files) while reporting planned size, effective line count, and excluded files clearly in `quest review` output.
- Apply the settled `## Waiting` policy cleanly in `packages/cli/src/review.ts` (keeping `levelAt` clamped to `XS`..`XL` and never letting exclusions weaken path-based risk floors).
- Update `README.md` and `quest review --help` to describe the behavior.
- Add unit/fakes tests covering: a diff staying under threshold (no escalation), an `S`/`M` diff growing across the threshold across commits, lockfile-only growth excluded from triggering escalation, renamed files, and path-based risk floors remaining intact.

## Waiting

- Maintainer: How should `quest review` act when a committed diff's non-generated line count exceeds the data-calibrated threshold for its `## Models` size?
  - Automatically raise the review level by one rung (clamped to `XL`) and report the planned vs effective size (Recommended) - routes stronger review to oversized `S`/`M` diffs immediately without blocking writers mid-PR
  - Refuse the review and ask the author to update `## Models` size or split the PR - keeps planned sizes honest and encourages splitting mixed changes, at the cost of extra friction on large legitimate refactors
  - Report a shadow recommendation (planned vs effective size and excluded files) without changing the review level until validated on a held-out window - avoids over-reviewing mechanical refactors before measuring false-positive rate

## Closes

- [#1607](https://github.com/kixel-ai/quest/issues/1607)
