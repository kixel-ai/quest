# [M] Fix lines record culprits in other repositories

## Goal

When a merged fix's `## Caused by` line names a culprit, or a replaced fix, in another allowlisted repository, `packages/server` records that breakage in ClickHouse under both the culprit's repository and the fix's repository, so `v_escaped_bugs`, `v_pr_cost`, `/routing`, and `/quality` attribute cross-repository fixes accurately and consistently, and a maintainer can correct or remove bad rows.

## Plan

✅ Decided 2026-11-30 by the maintainer on [kixel-ai/quest#1082](https://github.com/kixel-ai/quest/pull/1082#issuecomment-7292044157): that PR records only culprits in the fix's own repository, and this quest plans the cross-repository case (rejected: restricting them to the fix's installation; fixing everything in that PR). Amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): build this directly in `packages/server` + ClickHouse (`breakages`, `v_escaped_bugs`, `v_pr_cost`, `/quality`), dropping the retired Cloudflare Worker D1/DO overview totals, per-viewer visibility filtering (all views are internal behind Cloudflare Access), and alert-incident closure rules.

Design points to carry forward into ClickHouse:

- **Explicit repository columns.** Store `culprit_repo`, `fix_repo`, and `replaces_repo` (plus GitHub repository IDs where available from webhook payloads, so a rename does not break attribution) in ClickHouse `breakages`, and keep `v_escaped_bugs`, `v_pr_cost`, and `/quality` totals derived from the same view so counts always match lists.
- **Replacement references stay with their fix.** When a fix replaces an earlier fix in another repository, keep `replaces_repo` scoped strictly to that fix row so an unrelated fix never inherits an earlier `replaces` reference.
- **Correctable/removable rows.** Support an idempotent admin correction or tombstone row in ClickHouse (via `ReplacingMergeTree` / deletion marker) so a maintainer can remove or correct a misattributed cross-repository breakage.

Tests: a cross-repository `## Caused by` line is recorded once in ClickHouse `breakages` and reflected consistently in `v_escaped_bugs`, `v_pr_cost`, and `/quality` counts and lists; a cross-repo `replaces` stays scoped to its fix; a maintainer tombstone removes or corrects a row.

## Required

- [Push-first ingest server](/quest/m0/visibility/ingest.md) - ingests payload-only PR webhooks and `## Caused by` breakages into ClickHouse

## Related

- [Finder](/quest/m0/insight/finder.md) - same-repository breakages and queue validation
