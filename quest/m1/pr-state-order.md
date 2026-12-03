# [S] Keep merged PRs terminal in the ClickHouse index

## Goal

A delayed open webhook snapshot sharing a GitHub timestamp with the merge leaves the PR merged in query results and dashboard claims.

## Plan

[The PR state table](https://github.com/kixel-ai/quest/pull/1165) versions rows by GitHub’s `updated_at` alone. Make merged state terminal even when delivery order differs from event order. Preserve a genuine reopen of a closed-unmerged PR. Verify both same-second delivery orders, redelivery, and a reopen through the webhook and the effective `pulls`, `v_open_prs`, and linked quest claim queries after compaction.

Also exercise a queue landing where GitHub reports the PR closed as unmerged. Trusted landing evidence matching repository, base, PR number, and tested head must keep a delayed open snapshot from reviving either claim in `v_claims`. A genuine reopen on a new head remains visible.

The [dashboard’s spend view](https://github.com/kixel-ai/quest/pull/1260) accounts for recorded model costs and unknown spend. The [routing view](/quest/m0/insight/routing-view.md) owns PR outcome attribution when model or effort is missing.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan terminal merge ordering because a same-second open snapshot can keep a stale claim visible. The dashboard owns spend reporting and the routing quest owns outcome attribution. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Closes

- [#1235](https://github.com/kixel-ai/quest/issues/1235)
