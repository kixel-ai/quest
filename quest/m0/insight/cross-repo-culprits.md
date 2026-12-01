# [M] Fix lines record culprits in other repositories

## Goal

When a merged fix's `## Caused by` line names a culprit, or a replaced fix, in another repository Kixel Quest indexes, the index records that breakage under the culprit's repository, as it already does for a culprit in the fix's own repository. Only people allowed to see both sides see it, every count agrees with the list, and a maintainer can remove or correct it.

## Plan

✅ Decided 2026-11-30 by the maintainer on [kixel-ai/quest#1082](https://github.com/kixel-ai/quest/pull/1082#issuecomment-7292044157): that PR records only culprits in the fix's own repository, and this quest plans the cross-repository case (rejected: restricting them to the fix's installation; fixing everything in that PR).

Why: lines naming a culprit in another repository are rare, and the first version on #1082 drew six review findings that this quest must answer:

- **Authority over an incident.** A fix in one installation must not close an incident reported against a repository in another installation unless its author or merger may write there.
- **Counts match the list.** Dashboard totals (`packages/web/src/overview.ts`) must apply the same visibility as `breakages()`, so no count includes rows the list hides.
- **Repository IDs, not names.** Store the fix's and the replaced fix's repository by GitHub repository ID, so a rename or transfer does not break the link or the authority check.
- **Per-field visibility.** A replaced fix the reader can't see hides only that link, not the whole breakage.
- **Replacement references stay with their fix.** When an incident's fix changes to one in another repository, a `replaces` from the earlier fix must not carry over.
- **Removable rows.** A maintainer of the culprit's repository, or of the fix's, can remove or correct such a row; today only the sender or a culprit-repository maintainer replaces one, and the index's own rows have no sender to ask.

Commit `b49dcd8c` on #1082's branch holds that first version (a `fixRepository` and `replacesRepository` on `BreakageRecord`, `fix_repository` and `replaces_repository` columns, and the read-time filter in `breakages()`), as a starting point.

Tests: a cross-repository line is recorded once and shown only to someone who can read both repositories, counts included; a rename keeps the link; a fix in another installation without write access leaves the incident open; a maintainer removes the row.

## Related

- [Finder](/quest/m0/insight/finder.md) - same-repository breakages from the indexed body
