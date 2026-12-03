# [S] Keep merged PRs terminal in the ClickHouse index

## Goal

A delayed open webhook snapshot sharing a GitHub timestamp with the merge leaves the PR merged in query results and dashboard claims.

## Plan

[The PR state table](https://github.com/kixel-ai/quest/pull/1165) versions rows by GitHub’s `updated_at` alone. Make merged state terminal even when delivery order differs from event order. Preserve a genuine reopen of a closed-unmerged PR. Verify both same-second delivery orders, redelivery, and a reopen through the webhook and the effective `pulls`, `v_open_prs`, and linked quest claim queries after compaction.

The [dashboard’s spend view](https://github.com/kixel-ai/quest/pull/1260) accounts for recorded model costs and unknown spend. The [routing view](/quest/m0/insight/routing-view.md) owns PR outcome attribution when model or effort is missing.

## Waiting

- Maintainer: A delayed open snapshot can win a tie with a merge in the ClickHouse PR index. Should Quest plan a fix for terminal merged state? ([issue 1235](https://github.com/kixel-ai/quest/issues/1235))
  - Plan (Recommended) - A stale row can indefinitely misreport an open claim. The dashboard already shows measured spend, and the routing quest owns attributing outcomes without a pick.
  - Close - A same-second replay is rare and affects reporting. Changing a persisted version rule has a rollout cost.

## Closes

- [#1235](https://github.com/kixel-ai/quest/issues/1235)
