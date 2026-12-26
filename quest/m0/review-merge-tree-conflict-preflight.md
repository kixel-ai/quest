# [S] Refuse Round 1 of quest review via offline merge-tree when the branch already conflicts with base

## Goal

Stop `quest review` from spending $5–$15 reviewing a local branch that already conflicts with the latest base commit and is guaranteed to drop in the merge queue, by running an offline, read-only `git merge-tree` conflict pre-flight against the freshly fetched `base.sha` before starting Round 1 and refusing loudly with the exact conflicting file paths.

Non-goals: mutating the user's git branch or auto-merging `base` inside `quest review` (which stays strictly read-only), editing shipped agent skills/rules, or refusing read-only reviews of remote/contributor PRs (`--selected` / PR URL).

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ add a read-only `git merge-tree` conflict pre-flight before Round 1 in `quest review`, refusing only local branch reviews that genuinely conflict with fetched `base.sha` (ignoring conflicts that `quest resolve` or the base's `[land.generated]` deterministically settle), with zero git mutation and zero skill edits (rejected: auto-merging `base` inside `quest review`; relying on skill prose alone).

Evidence: 14-day telemetry shows `merge_conflict` drops more than double total PR spend on `M`/`L` quests (`$39.31` vs `$19.75` on `M`, `$72.25` vs `$31.28` on `L`), with review spend jumping 2.2x–3.1x because agents review stale heads and then pay for a second full review after conflict resolution. `quest review` already fetches `base.sha` before Round 1 (`packages/cli/src/review/review.ts:144`), so checking `git merge-tree` adds ~20 ms and zero network calls.

Implementation:

- **Read-only conflict pre-flight (`packages/cli/src/pr/base-merge.ts`, `packages/cli/src/review/review.ts`)**:
  - Extract or expose a lightweight read-only helper from `packages/cli/src/pr/base-merge.ts` (reusing its pinned git settings, `theirs` `.gitattributes`, `quest resolve` conflict-settlement check, and `theirs`'s `[land.generated]` path filter) that takes `(root, head, base)` and returns the sorted list of unresolved conflicting paths (empty when clean or when every conflict is settled by `quest resolve` or `[land.generated]`).
  - Call this helper in `packages/cli/src/review/review.ts` right after `base` and `checkoutHead` are resolved, **only** when:
    - `selected === undefined` (local branch review, never read-only review of a contributor/remote PR URL, which must still be able to post feedback on conflicted PRs),
    - `accept === undefined` (`quest review accept` records an acceptance, not a new round), and
    - Starting Round 1 (no prior round on this branch/PR yet, or starting a fresh round after a new commit—apply whenever no prior review already covers `checkoutHead`, and skip if `checkoutHead` is already an ancestor/descendant with clean merge). Specifically, running it whenever `selected === undefined && accept === undefined` before dispatching any reviewer seats protects both Round 1 and later-round pushes against reviewing an already-conflicted head, while `--replay` / already-passing identical-diff checks still work because a clean base merge never conflicts.
  - When unresolved conflicts exist, throw `ReviewRefusal` naming the conflicting files (capped cleanly if long) and telling the caller to merge `base.ref` first before running `quest review` (exiting 3 as other review refusals do).
  - Skip the check gracefully only if the clone is shallow and has no common ancestor? No—fail loud only on genuine merge conflicts, and if `merge-base` has multiple bases or shallow history prevents `merge-tree`, fall through with a warning rather than blocking valid shallow checkouts.
- **Docs & tests**:
  - Document the pre-flight conflict refusal in [docs/review.md](/docs/review.md).
  - Add unit tests in `packages/cli/test/review.test.ts` (or a focused `review-conflict-preflight.test.ts`) covering: (a) clean non-conflicting base ahead of branch proceeds normally, (b) conflict confined to `quest/**/*.md` settled by `quest resolve` proceeds normally, (c) conflict confined to base `[land.generated]` paths proceeds normally, (d) true code/doc conflict refuses before invoking any reviewer harness and lists the exact conflicting paths, and (e) read-only PR URL review (`selected`) is not refused on conflict.
  - Run `just check` and `just test`.

## Related

- [Spike overlap-aware quest next serialization on 14-day conflict history](/quest/m1/orchestrator/spike-next-overlap-serialization.md) - complementary upstream conflict prevention before work starts
- [Spike disjoint-cone parallel landing and sandboxed AST merge replay](/quest/m1/factory-2/spike-disjoint-cone-and-ast-merge.md) - downstream queue-side conflict handling
