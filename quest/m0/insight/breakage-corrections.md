# [M] Maintainers can correct or remove indexed breakages

## Goal

A maintainer can remove a bad merged-fix attribution or correct the row it produced. The change survives webhook redelivery, host uploads and historical re-import, and takes effect in both quality and cost reports.

## Plan

The ClickHouse webhook already writes both same-repository and foreign fixes. The [parked draft](https://github.com/kixel-ai/quest/pull/1140) identified the need to correct both. This work can ship on the existing schema independently of repository identity and replacement-link handling.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Maintainers correct or remove breakage rows with a server-local admin command that appends an override. The dashboard and query API stay read-only (rejected: a remote CLI with a repository-scoped write endpoint). [Maintainer decision](https://github.com/kixel-ai/quest/pull/1295#issuecomment-7363343951)

- Address the complete effective row `v_breakages` folds from `breakage_reports` (migration 0012), including the repository that owns an incident. For a line without an incident use the qualified culprit and fix. Preserve the original merged-body evidence. Create the table for versioned overrides in a numbered migration. Append each correction or tombstone with the admin command. Bind an override to the same repository across re-imports, using the importer’s repository ID evidence so a rename or reuse of its old name cannot change the target. Give that decision precedence over ordinary inputs regardless of arrival time. A correction that changes the culprit, fix or incident key must suppress the old attribution and present the replacement together, including across retries.
- Have `v_escaped_bugs`, `v_pr_cost` and `v_model_cells` read the same effective breakages before their respective joins, cost split and window filters. Keep the dashboard, `quest query` and ordinary ingest credentials read-only with respect to corrections.
- Exercise removal of a same-repository row and correction of a cross-repository culprit to a different key. Repeat the operation, replay the original merge, rename the imported repository, reuse its old name for a different repository and rerun the historical import. Verify the removed row stays suppressed and the new repository’s row stays visible. Check the list, cost redistribution and escape count against the expected surviving PRs, and verify that an ordinary sender cannot change the override.

## Related

- [Cross-repository culprits](/quest/m0/insight/cross-repo-culprits.md) - the webhook already supplies both repository names for a correction.
