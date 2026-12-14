# [M] Add per-repository Backlog table (untriaged issues and open PR counts) to packages/server

## Goal

Complete the built-in repository matrix and drill-downs for imports and mutually exclusive Draft, Ready and Merging PR counts. Include GitHub auto-merge and native queue membership alongside Quest queue snapshots. Verify that the issue seed and signed issue updates agree with GitHub.

Non-goals: porting the retiring `packages/web` Worker's periodic reconcile polling loop, modifying `packages/web`, or introducing new 1-minute refreshable materialized views.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`, recorded in [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md)): ✅ stop investing in `packages/web`, closed draft [kixel-ai/quest#1456](https://github.com/kixel-ai/quest/pull/1456), and track the Backlog table for `packages/server` post-cutover in [kixel-ai/quest#1516](https://github.com/kixel-ai/quest/issues/1516).

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1516](https://github.com/kixel-ai/quest/issues/1516)): ✅ classify open PRs into mutually exclusive `Draft` (`draft = true`), `Merging` (currently queued/testing in `quest land` via `queue_events`, or in GitHub's native merge queue / `auto_merge` enabled via GitHub state), and `Ready` (all other open PRs) (rejected: using only `quest land` `queue_events`, which misses GitHub native merge queue / `auto_merge`).

Implementation notes:

- **GitHub App & webhook ingestion (`packages/server/src/shared/webhook.ts`, `packages/server/src/shared/issues.ts`):**
  - Reuse the dashboard's complete open-issue seed and signed updates keyed by repository ID. Verify the App has Issues read permission and issue events enabled. Keep missing seed coverage distinct from zero and test label changes, transfers and replay.
  - Track both `pull_request.auto_merge` and GitHub native merge-queue membership (`merge_queue` / `mergeQueueEntry` via `pull_request` / `merge_group` webhooks and initial seeding), because GitHub can enqueue a ready PR directly with `auto_merge` unset. Persist both on `pulls` / `v_open_prs` (alongside `draft`, which `v_open_prs` already carries), and guard `queue_events`-derived `Merging` state against stale entries from missed dequeues or closed/merged PRs.
- **Initial seeding (`packages/server/src/shared/sync-tree.ts`):**
  - Seed open issues, PR `auto_merge`, and GitHub native merge-queue membership (`mergeQueueEntry` via GraphQL, since REST `/pulls?state=open` omits `mergeQueueEntry`) during `quest sync-tree` without adding any periodic reconcile cron (`quest/m0/visibility/README.md`).
- **Queries & UI (`packages/server/dashboards/`):**
  - Keep the built-in Overview counts and Pipeline drill-downs in agreement. Reuse the dashboard's existing issue and PR reads. Prefer a fresh complete poll over previous events, guard legacy transitions by PR head and base, and preserve unknown membership when evidence expires.
- **Verification:** test counts and drill-downs agree across issue open/reopen/label/unlabel/close, repo rename, PR draft/ready toggles, `auto_merge`, and `quest land` `queue_events` transitions, and spot-check a real repository against GitHub.

## Related

- [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md) - relaxed from `## Required` to `## Related` on 2026-12-14 (maintainer, `/quest-run`) now that `packages/server` is live

## Closes

- [#1516](https://github.com/kixel-ai/quest/issues/1516)
