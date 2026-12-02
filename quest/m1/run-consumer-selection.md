# [S] Select downstream consumer tasks in scoped quest run when a producer is affected

## Goal

When a diff affects a producer task in scoped `quest run`, task selection transitively selects downstream tasks whose `after` chain depends on that producer, while still honoring each consumer's `exclude` patterns, tier, platform, and explicit `--only` picks, so producer edits cannot produce false-green gates.

Non-goals: pulling in unrelated tasks that merely share a prerequisite added to run another selected consumer, or overriding explicit `exclude` patterns.

## Plan

Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1206](https://github.com/kixel-ai/quest/issues/1206)): ✅ honor consumer `exclude` patterns during forward propagation (rejected: forward-propagating past `exclude`, which would break existing explicit exclusions in `test/manifest.test.ts` and `quest.toml` where `web-skew` and `test-web-integration` deliberately exclude `packages/web/src/client/` despite `after = ["web-assets"]`).

Cause: `selectTasks` in `packages/core/src/core/manifest.ts` currently closes only backwards over `after` (pulling prerequisites of directly affected tasks) and never forwards (pulling consumers of directly affected producers), even though `packages/cli/src/run.ts` hashes each producer's digest into its consumer's cache key. In `quest.toml`, `[tasks.web-assets]` already drifted from its consumers `[tasks.tsc-web]` and `[tasks.web-skew]`.

- In `packages/core/src/core/manifest.ts`, propagate affected files/selection forward across `after` edges (transitively through multi-step chains) starting ONLY from tasks directly affected by the changed paths, never from prerequisites pulled in solely by backwards closure for another consumer.
- Filter forward-propagated changes against the consumer's `exclude` patterns: if every changed file that triggered the producer matches the consumer's `exclude`, do not select that consumer; otherwise select it (subject to `includes(pick.tier, task.tier)` and `runsHere(task)`).
- Keep `--only` strictly limited to the explicitly requested tasks (plus their backwards prerequisites) with no forward expansion.
- Audit `quest.toml` for redundant producer paths copied into consumers only to work around missing forward selection, removing obvious duplication where safe.

Tests: unit tests in `test/manifest.test.ts` and CLI integration test in `test/run.test.ts` verifying: a producer-only edit selects a consumer (and a 3-step `A -> B -> C` chain) under scoped `quest run --tier gate --base HEAD`; an unrelated edit skips both; a consumer-only edit pulls in its prerequisite without pulling in a sibling consumer of that prerequisite; a producer edit touching only files matched by the consumer's `exclude` does not select that consumer; `--only`, tier, and platform filters remain honored.

## Closes

- [#1206](https://github.com/kixel-ai/quest/issues/1206)
