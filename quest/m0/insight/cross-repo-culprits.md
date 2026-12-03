# [M] Keep cross-repository breakages attributed through repository renames

## Goal

A merged fix can name a culprit and a replaced fix in other allowlisted repositories, including across GitHub App installations. After a rename or transfer, the quality list still links the right PRs and routing still charges the fix to the same culprits.

## Plan

✅ On 2026-12-02 the maintainer chose to re-plan now and close the parked Worker draft after this plan lands (rejected: keep it parked, or close it and re-plan later). The earlier decision to include culprits across installations still applies. The coordinator owns closing the draft after landing and verifying its upstream claim has cleared before the [milestone move](/quest/m0/m0-blocks-releases.md). [Parked draft and review findings](https://github.com/kixel-ai/quest/pull/1140) · [Original scope](https://github.com/kixel-ai/quest/pull/1082#issuecomment-7292044157)

The [schema](https://github.com/kixel-ai/quest/pull/1165) and [webhook](https://github.com/kixel-ai/quest/pull/1259) have landed. `packages/server/src/webhook.ts` calls `packages/core/src/core/caused.ts`'s `causedBy` on the merged body. It writes one logical row with `repository` for the culprit, `fix_repository` for the fix and `replaces_repository` for the earlier fix. Migration 0002 keys an incident by its culprit repository and incident ID. Without an incident it keys by both qualified PRs. Today the writer accepts the repository text in a line even if the App has never seen that repository, and the joins use names that can change.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Internal attribution covers the repositories the Kixel Quest App is installed on under the internal owners. Seed the installed set and track signed App repository additions, removals, and renames locally (rejected: an explicitly configured set of repository IDs). [Maintainer decision](https://github.com/kixel-ai/quest/pull/1295#issuecomment-7363343951)

- Resolve the three references from signed repository identity evidence. The delivery supplies the fix repository's ID. Foreign references contain names and PR numbers only. Retain observed IDs and names with enough history to resolve the name at the merge. Keep a reference awaiting evidence distinguishable from an accepted breakage so a first delivery before seed can be resolved later. A reused name alone must never move blame to its new owner. Apply the selected admission rule to the fix and culprit, and omit an ineligible replacement link while keeping an otherwise eligible breakage. Preserve attribution of existing rows when their identity can be established. Carry existing corrections and tombstones to the same repository identities when re-keying rows. Keep ambiguous historical names identifiable for correction.
- Use the merged body as evidence of what the fix reported. Only a signed merge from an admitted repository can establish live merged-fix attribution. Ordinary `/ingest/records` uploads cannot establish, change, or clear signed fix attribution, including when an incident report omits the fix. The [visibility pivot](https://github.com/kixel-ai/quest/pull/1162) retired the viewer-specific privacy rules, the cached `/factory` report's access snapshot, and GitHub membership checks for closers with or without a Quest sign-in. PR delivery stays payload-only. Equal incident text in two repositories leaves each repository's report intact. There is no cross-repository alert move or closure by bare ID.
- Retain the shipped view semantics. `v_escaped_bugs` shows the qualified fix and its whole spend per listed breakage. `v_pr_cost` divides that spend equally across distinct qualified culprits, even if one has several incident rows. `v_model_cells` counts a qualifying culprit PR once in its seven-day rate. These feed `/quality` and `/routing`. Use a new numbered migration for changes to applied tables or views.

Exercise a signed merge and its redelivery against ClickHouse. Use a fix costing 12 units naming same-numbered culprits in two repositories, one with two incidents. Expect three list rows, two charges of 6, and one eligible escape per culprit. Rename a repository, reuse its former name for a different ID, and verify historical links, costs, and any pre-existing override still affect only the original repository. Deliver a reference before its repository evidence, then introduce that evidence and check admission exactly once. After the signed merge, post an ordinary report for the same incident with `fix: null` and verify the signed fix link and its cost remain. Also submit a merged-fix claim for an excluded repository through records ingest and check that it contributes no rows or cost. Cover a valid signed line whose replacement alone is excluded.

For ordinary reports before a signed fix, `packages/server/src/rows.ts` currently writes each upload as a complete replacement. Exercise adding a culprit after the first alert, then sending a later alert with the culprit omitted. Keep the earliest observation and known culprit with its associated metadata. Repeat concurrently, in reverse order, and after ClickHouse compaction. Replaying a host report after a signed fix or a maintainer override must preserve the higher-authority attribution.

## Waiting

- Maintainer: Ordinary incident uploads can erase an earlier time or a known culprit. Should the existing cross-repository breakage quest also reconcile reports for the same incident? ([issue 1272](https://github.com/kixel-ai/quest/issues/1272))
  - Fold in ordinary incident updates (Recommended) - the quest already protects signed fixes from these same writes and can verify both sources together.
  - Create a separate ingest quest - could ship sooner but requires coordination over the same ClickHouse rows and replay order.
  - Drop the import - leaves ordinary updates able to erase known incident evidence.

## Closes

- [#1272](https://github.com/kixel-ai/quest/issues/1272)

## Related

- [Replacement links](/quest/m0/insight/breakage-replacements.md) - a replacement belongs to its particular fix.
- [Breakage corrections](/quest/m0/insight/breakage-corrections.md) - removal and correction also apply to same-repository rows.
- [GitHub webhooks](/quest/m0/visibility/webhooks.md) - the writer is on main. Deployment and delivery cutover are tracked here.
- [Finder](/quest/m0/insight/finder.md) - owns queue validation using the core parser.
- [CLI breakage parser](/quest/m1/cli-breakage-parser.md) - owns CLI parsing and unread culprit reporting.
- [Unindexed culprits](/quest/m0/insight/unindexed-culprits.md) - owns missing PR metadata after a repository is admitted.
