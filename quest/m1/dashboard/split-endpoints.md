# [M] Split dashboard API endpoints by view and repository

## Goal

Add view-scoped, lazily loaded dashboard endpoints (`/dashboard/attention`, `/dashboard/projects`, `/dashboard/project?repo=...`, `/dashboard/models/<tab>`, and `/dashboard/system/<tab>`) to `packages/server/dashboards/` so the home page loads only lightweight cross-repo exceptions and per-repo rollup counts (no full quest tree on boot), per-repo detail loads on demand, and Models/System sub-tabs load independently without the multi-second monolithic `/dashboard/models` stall.

Non-goals: removing the legacy `/dashboard/{overview,watch,book,queue,models,cost,CI,Plans,Caches,commands,data}` endpoints yet (kept until the frontend cutover finishes in the UI quests so `main` stays deployable at every commit) or changing `/reports/*` queries.

## Plan

Decided 2026-12-14 (maintainer, `/quest-plan`): ✅ split endpoints by view and repo (`/dashboard/attention`, `/dashboard/project?repo=...`, per-subtab models and system endpoints) rather than keeping one overview bundle or only splitting Models (rejected: keeping monolithic `/dashboard/overview`; frontend-only redesign).

- **New endpoints in `packages/server/dashboards/pages.ts` and `packages/server/dashboards/server.ts`** (all Access-authenticated `GET`-only, bounded concurrency, per-key 60s in-flight/result cache, keeping `/reports/*` intact):
  - `GET /dashboard/attention`:
    - `pulse`: 14-day daily totals (merges, escapes, spend, sessions, gate waits) for the slim 7d/1d KPI strip.
    - `needsMe`: items requiring the maintainer across open PRs and quests:
      - Open PRs with `maintainer_waiting > 0` (draft hand-backs or ready PRs carrying maintainer waits), OR ready PRs with `afk_unsure = true` (held for `/quest-back` review), OR ready PRs with `review_outcome = 'passed'` that are neither in GitHub's merge queue, auto-merge, nor a fresh `queue_snapshots` poll (awaiting a maintainer merge pick, such as `quest-plan/*`).
      - Quests with `maintainer_waiting > 0` (including `decision`, `prose`, and `action`/`pc` wait kinds with structured `wait_items`).
      - Ordered ready PRs needing a pick or AFK review first, then draft PRs with maintainer waits, then quests with maintainer waits (newest updated first within each group).
    - `ciFailing`: 7-day CI job groups with ≥50% failure rate (min 3 runs) or flagged regressions, sorted high-failure first (`(failures > 0 AND failures * 2 >= runs) DESC, regressions DESC, failures DESC`).
    - `queueBacklogs`: fresh queue polls with depth ≥ 10 or stale polls, plus open dropped PRs with their latest drop `reason`.
    - `wastedChurn`: 7-day repositories with high closed-unmerged PR counts or wasted spend (from `v_wasted_spend`).
    - `stalePRs`: count and sample of open PRs untouched >7 days.
    - `hosts` / `gaps`: active/stale host heartbeat coverage (flagging both quiet expected hosts and stale non-expected hosts), live host viewer list + interval, and non-quiet ingestion/cache staleness gaps.
    - `repoSummary`: lightweight per-repository rollup counts (draft, ready, merging, waiting, maintainer_waiting, quest counts by state, 7d merges, 7d escapes, 7d spend, archived, seeded, import count) — **no individual quest rows**.
    - `recentSessions`: last 12 sessions enriched with `pulls`, `quest`, `harness`, and fallback `model`/`effort` from `models[]` when top-level `model`/`effort` is null.
  - `GET /dashboard/projects`: full active/archived repository rollup, milestone-level quest counts per repository (for the Projects overview & Milestone matrix), and `releases` (`ui_release_propagation`, so downstream release lag stays visible once populated) without shipping every quest file row.
  - `GET /dashboard/project?repo=<owner/name>`: parameterized single-repository read (validated against admitted/known repository names, never user-supplied SQL, short-lived bounded cache) returning that repo's quests (with `wait_items`), open PRs (with `wait_items`), queue polls, queue history, queue wait/build timings, 14-day trends, open untriaged issues (when seeded), and 7-day CI jobs.
  - `GET /dashboard/models/<tab>` (`summary`, `reviewers`, `decisions`, `experiments`, `coverage`, `spend`, `quality`): each sub-tab executes only its own ClickHouse queries instead of running all 9 model queries together.
  - `GET /dashboard/system/<tab>` (`fleet`, `plans`, `ci`, `caches`, `commands`, `sources`): each sub-tab loads independently; `ci` sorts ≥50%-failing jobs first; `sources` renames duplicate `prBugs` report title to `"PR culprits and fixes"` in `queries.ts`.
- Keep all queries read-only against the restricted reader role, bound high-cardinality result sets, and verify Access enforcement (401/403/400/404/405) on every new route.
- Add tests in `packages/server/test/pages.test.ts` and `packages/server/test/dashboard.test.ts` exercising every new endpoint against both an empty store and the populated fixture, plus invalid/missing `?repo=` rejection and payload bounds.
- Verification: `just check` and `just test` pass.

## Required

- [Persist structured wait metadata on PRs and quests](/quest/m1/dashboard/structured-waits.md) - supplies `wait_items` and `maintainer_waiting` for `/dashboard/attention` and `/dashboard/project`
