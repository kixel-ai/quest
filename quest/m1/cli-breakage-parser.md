# [XS] Unify CLI breakage parsing onto shared causedBy and report unread culprits

## Goal

`packages/cli/src/breakage.ts` uses the same `## Caused by` parser as the server (`causedBy`, moved into `packages/core` if still only in `packages/web/src/caused.ts`), and `packages/cli/src/usage.ts` reports 404/unreadable culprit PRs in a new `unreadCauses` field rather than silently skipping them, so CLI escape reads match server parsing without silent drops.

Non-goals: adding separate unclassified-bullet or escape-sensitivity reporting tables (rejected during `/quest-import` of [kixel-ai/quest#1201](https://github.com/kixel-ai/quest/issues/1201)).

## Plan

Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1201](https://github.com/kixel-ai/quest/issues/1201)): ✅ unify CLI breakage parsing onto the shared parser and surface unreadable culprit PRs in `usage.ts` (rejected: building separate unclassified-bullet or sensitivity reports; cross-repo culprits, unindexed culprits, and bad-syntax queue refusals are already owned by [cross-repo-culprits.md](/quest/m0/insight/cross-repo-culprits.md), [unindexed-culprits.md](/quest/m0/insight/unindexed-culprits.md), and [finder.md](/quest/m0/insight/finder.md)).

Placed in `quest/m1/` rather than inside `m0`'s [finder.md](/quest/m0/insight/finder.md) so this non-blocking CLI cleanup never holds `stable` releases and does not wait on `finder.md`'s reviewer-wording rollout.

- Move `causedBy` (and its shared helpers) from `packages/web/src/caused.ts` into `packages/core/src/core/breakage.ts` (if not already moved by [finder.md](/quest/m0/insight/finder.md) or [webhooks.md](/quest/m0/visibility/webhooks.md)), re-exporting it for `packages/web`, `packages/server`, and `packages/cli`.
- Replace `packages/cli/src/breakage.ts`'s stricter regex (`causeLines`) with the shared `packages/core` `causedBy` parser so `*` bullets, bare `owner/repo#N`, alternate separators, and continuation lines parse identically in CLI and server.
- Add a new `unreadCauses` field to `packages/cli/src/usage.ts` (parallel to existing `unreadFixes` and `unreadPaths`) so 404 or unreadable culprit PRs are reported instead of silently skipped.

Tests: unit tests verifying `packages/cli/src/breakage.ts` parses every bullet/reference/separator form that `causedBy` accepts; `usage.ts` test verifying a 404 culprit PR appears in `unreadCauses` rather than vanishing silently.

## Closes

- [#1201](https://github.com/kixel-ai/quest/issues/1201)

## Related

- [Breakages come from the indexed body](/quest/m0/insight/finder.md) - also shares the `packages/core` `causedBy` parser
