# [S] Reconcile reviewed, queue-tested, and landed commit SHAs in ClickHouse views

## Goal

Expose each landed PR's queue-tested head (`queue_landings.candidate`) alongside GitHub's `pulls.head_sha` in `v_landed` and add a `v_pr_review_coverage` ClickHouse view that matches `review_runs.head` against either `tested_head` or `head_sha` (preferring `tested_head` when present), so review-coverage queries stop dropping landed PRs whose branch tip moved during queue landings.

Non-goals: extending `queue_landings` wire fields from `quest land`, rewriting GitHub merge commits, adding periodic repository scans, or reconciling missing GitHub merge rows at cutover (owned by [merged-pull-gaps.md](/quest/m0/visibility/merged-pull-gaps.md)).

## Plan

Decided 2026-12-12 (maintainer): ✅ reconcile reviewed, queue-tested, and landed heads purely in ClickHouse views over existing `pulls`, `queue_landings`, and `review_runs` tables so the fix is retroactive with zero wire changes (rejected: also extending `queue_landings` wire/table from `quest land` to record `reviewed_head` and `landed_commit`).

During the December 9–12 audit, 93 additional merged PRs had matching passing review evidence on their `queue_landings.candidate` head that exact joins against `pulls.head_sha` missed.

Implementation notes:

- Add a ClickHouse migration updating `v_landed` (currently in `packages/server/migrations/0017_repository_identity.sql:295-306`) to left-join the latest `queue_landings FINAL` row per `(repository_id, unresolved, base, number)` for GitHub-merged PRs as well, exposing `tested_head Nullable(FixedString(40))` alongside `head_sha` (keeping existing columns backwards-compatible for all downstream views).
- Add a flat read-only `v_pr_review_coverage` view (readable by `quest_ro`) over `v_landed` and `v_review_runs` that matches a landed PR's passing/accepted review run against `tested_head` first and falls back to `head_sha`, recording which head matched (`tested`, `head`, `earlier`, or `none`) so audits and dashboards distinguish genuine review gaps from queue-moved heads.
- Update any dashboard review-coverage queries in `packages/server/dashboards/` or `mistake-audit.md` guidance that currently join `v_landed.head_sha = review_runs.head` directly to use `v_pr_review_coverage`.

Tests: seeded ClickHouse view tests in `packages/server/test/` covering (1) a GitHub-merged PR whose `review_runs.head` matches `pulls.head_sha`, (2) a GitHub-merged PR whose branch moved on landing so `review_runs.head` matches `queue_landings.candidate` (`tested_head`) rather than `pulls.head_sha`, (3) a queue-landed closed PR, and (4) a PR with reviews only on an older unlanded head.

## Related

- [Reconcile missing merge records against GitHub at cutover](/quest/m0/visibility/merged-pull-gaps.md) - reconciles missing `v_pulls` merge records at Worker cutover
