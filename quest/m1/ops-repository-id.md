# [S] Key the /ops repository filters on repository ID

## Goal

The `/ops` dashboard panels filter and group repositories by `repository_id`, showing `<name>` or `<name> (id N)` only as display text, so two repositories can never share a panel row or filter value however their names collide.

Non-goals: the public `v_*` views' name and URL columns, which keep the current marking rule.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [#1375](https://github.com/kixel-ai/quest/issues/1375)): ✅ plan in `m1` (rejected: close, relying on the `(id N)` marks).

- Builds on [kixel-ai/quest#1370](https://github.com/kixel-ai/quest/pull/1370), which adds `repository_id` to `ui_queue` and the name marks; every review round there found another way two labels could collide.
- Imported rows that carry no ID still group by ID plus name.

## Required

- [Cross-repo culprits](/quest/m0/insight/cross-repo-culprits.md) - adds `repository_id` to `ui_queue` and the name marks this keys on

## Closes

- [#1375](https://github.com/kixel-ai/quest/issues/1375)
