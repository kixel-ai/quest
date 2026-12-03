# [M] Maintainers can correct or remove indexed breakages

## Goal

A maintainer can remove a bad merged-fix attribution or correct the row it produced. The change survives webhook redelivery, host uploads and historical re-import, and takes effect in both quality and cost reports.

## Plan

The ClickHouse webhook already writes both same-repository and foreign fixes. The [parked draft](https://github.com/kixel-ai/quest/pull/1140) identified the need to correct both. This work can ship on the existing schema independently of repository identity and replacement-link handling.

- Address the complete logical row from migration 0002, including the repository that owns an incident. For a line without an incident use the qualified culprit and fix. Preserve the original merged-body evidence. Record a versioned admin correction or tombstone in a new numbered migration. Give that decision precedence over ordinary inputs regardless of arrival time. A correction that changes the culprit, fix or incident key must suppress the old attribution and present the replacement together, including across retries.
- Have `v_escaped_bugs`, `v_pr_cost` and `v_model_cells` read the same effective breakages before their respective joins, cost split and window filters. Keep the dashboard, `quest query` and ordinary ingest credentials read-only with respect to corrections.
- Exercise removal of a same-repository row and correction of a cross-repository culprit to a different key. Repeat the operation, replay the original merge and rerun the historical import. Check the list, cost redistribution and escape count against the expected surviving PRs, and verify that an ordinary sender cannot change the override.

## Waiting

- Maintainer: How should a maintainer authorize and submit a breakage correction while the dashboard and query API stay read-only?
  - Use a server-local admin command (Recommended) - existing administrative access can select the row and append the override without exposing a network write route.
  - Allow maintainers of either involved repository to submit from a remote CLI - supports delegated cleanup, but needs a separately authenticated, repository-scoped write endpoint.

## Related

- [Cross-repository culprits](/quest/m0/insight/cross-repo-culprits.md) - the webhook already supplies both repository names for a correction.
