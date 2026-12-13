# [XS] Skip review writer discovery unless an override can select a weaker model

## Goal

Skip `deps.writers` (`knownWriters()` transcript scanning and synchronous ClickHouse HTTP lookup) in `packages/cli/src/review.ts` whenever no candidate model in the active review lineup can satisfy `weaker(candidate.model, *)`, eliminating dead disk and network work on every default `quest review` invocation.

Non-goals: deleting `readPullWriters()` or `iterateEntry()` in `packages/cli/src/writers.ts` (still needed for `/quest-iterate` A/B cohort persistence), changing `REVIEWS` or `weaker()` policy in `packages/cli/src/models.ts`, or changing `--exclude-model` behavior.

## Plan

Decided 2026-12-12 (maintainer): ✅ skip `knownWriters()` during `quest review` unless an explicit `--model` override (or a future `REVIEWS` entry) could actually be excluded by `weaker()`.

Currently `packages/cli/src/models.ts:66-111` defines `weaker(reviewer, writer)` strictly for `claude-sonnet-5-5`, which appears in zero entries of `REVIEWS` (`XS`–`XL` seat only `gpt-6.3-astra` and `claude-opus-5-5`). Yet `packages/cli/src/review.ts:3937-3941` calls `deps.writers` unconditionally whenever `--exclude-model` and `--accept` are absent, triggering local transcript reads and a synchronous ClickHouse query (`readPullWriters()`) whose result changes eligibility for zero of the 40 writer/reviewer combinations.

Implementation notes:

- Add a tiny helper (e.g., `needsWriters(options, reviews)` in `packages/cli/src/models.ts` or `review.ts`) that checks whether any candidate model in `REVIEWS` (across reachable levels) or `options.model` (canonicalized) can ever make `weaker(candidate, someOtherModel)` true.
- In `packages/cli/src/review.ts:3937`, call `deps.writers` only when `(options.exclude ?? []).length === 0 && options.accept === undefined && needsWriters(options)`.
- Keep `authored()` and `knownWriters()` intact so an explicit `--model claude-sonnet-5-5` (or any future weaker model added to `REVIEWS`) still triggers writer discovery and fails closed as before.

Tests: unit tests in `test/review.test.ts` verifying default `quest review` never invokes `deps.writers`, while `--model claude-sonnet-5-5` still invokes `deps.writers` and rejects when a stronger writer authored the PR.

## Related

- [Slim quest review status attestation, move ingest preflight async, and delete --carry](/quest/m1/slim-quest/slim-review-and-status.md) - removes the remaining synchronous Kixel Quest network probe from `quest review`
