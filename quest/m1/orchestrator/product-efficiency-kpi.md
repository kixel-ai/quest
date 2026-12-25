# [S] Add 4-bucket product-code efficiency panel to kixel.quest

## Goal

Surface what share of fleet compute actually writes net-new product code versus review/coordination overhead, bug-fix rework, and tooling meta-work by adding a top-level "Net-new product build %" KPI and 30-day 4-bucket spend breakdown to `kixel.quest`'s `models/spend` and `projects` overview pages, driven by existing ClickHouse views and an optional `QUEST_META_REPOS` environment variable so open-source deployments remain repository-agnostic.

Non-goals: adding new ClickHouse ingestion endpoints or raw tables, hardcoding private repository names in `packages/server`, or re-introducing PR spend caps.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ add a 4-bucket efficiency panel (Net-new product build / Review & coordination / Fix rework / Tooling meta-work) to `kixel.quest` (`models/spend` and `projects` overview), with meta-repositories configured via server environment variable so the open-source server stays repository-agnostic (rejected: 3-bucket panel without meta-work separation; dropping the KPI).

Implementation:

- **Optional `QUEST_META_REPOS` server configuration (`packages/server/src/main.ts`, `packages/server/dashboards/server.ts`)**:
  - Parse optional `QUEST_META_REPOS` (comma-separated `owner/repo` entries, lowercased and validated, defaulting to empty) alongside existing comma-separated env vars (`QUEST_EXPECTED_HOSTS`, `QUEST_INTERNAL_OWNERS`).
  - Pass the normalized list into `dashboard()` as a ClickHouse parameter (`param_meta_repos`) so queries never hardcode repository names.
- **Disjoint 4-bucket efficiency queries (`packages/server/dashboards/pages/models-spend.ts`, `packages/server/dashboards/pages/projects.ts`, `packages/server/dashboards/queries/spend.ts`)**:
  - Partition all daily and 7-day/30-day spend (both API `$` and subscription-effective `$`) from `v_priced_sessions` / `ui_spend` joined with landed fix PRs (`v_escaped_bugs` / `ui_merges` fix commits / `v_pr_cost`) into four strictly disjoint buckets that sum to 100% of total spend:
    1. **Tooling meta-work**: all spend where `lower(repository)` is in `param_meta_repos` (0 and omitted from legend when `QUEST_META_REPOS` is unset).
    2. **Fix rework**: non-meta spend attributed to fix PRs (PRs that carry `## Caused by` or fix commits recorded in `v_escaped_bugs` / `v_landed` fix classification).
    3. **Net-new product build**: non-meta, non-fix spend with `role = 'implementing'` (excluding `interactive`, which is the fallback for ad-hoc sessions outside any quest workflow so Q&A chats cannot inflate build share).
    4. **Review, coordination & ad-hoc overhead**: all remaining non-meta, non-fix spend (`reviewing`, `iterating`, `planning`, `advising`, `coordinating`, `merging`, `interactive`, `classifying`, `breaking`, unattributed).
  - Return both daily 30-day series (for a stacked area/bar trend) and 7-day rolling summary totals + `net_new_pct` (with `spend_complete` / lower-bound indicator matching existing spend panels).
- **Dashboard UI (`packages/server/dashboards/ui/models-spend.js`, `packages/server/dashboards/ui/projects.js`)**:
  - Show a top-level "Net-new product build %" KPI card (7-day share in both API `$` and sub-effective `$`) and 4-bucket stacked trend on `models/spend`, plus a compact summary stat on `projects`.
- **Verification**:
  - Add ClickHouse query and dashboard tests in `packages/server/test/` asserting: `QUEST_META_REPOS` parsing (empty default, valid list, malformed input failure), exact disjointness (`bucket1 + bucket2 + bucket3 + bucket4 === total_spend` across mixed meta, fix, implementing, and reviewing sessions), and clean rendering with and without `QUEST_META_REPOS`.
  - Run `just check` and `just test`.

## Related

- [Share health checks and bound dashboard fan-out](/quest/m0/scaling/cache-health-and-bound-dashboard-fanout.md) - touches `packages/server/dashboards/`
- [Pivot kixel.quest to a ClickHouse visibility and metrics layer](/quest/m0/visibility/README.md) - active dashboard cutover
- [Add ClickHouse compaction, partitions, TTLs, and materialized views](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md) - complements ClickHouse dashboard read efficiency
