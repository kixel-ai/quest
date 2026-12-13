# [M] Reconcile missing merge records against GitHub at cutover

## Goal

The [December 12 audit](https://github.com/kixel-ai/quest/pull/1892) found 83 GitHub merges missing from `v_pulls`' merged set during December 6–8 UTC. Verify that each affected PR has its GitHub merge time and no stale open entry after the final import. Comparing the two databases alone misses omissions they share.

## Plan

- Compare the public repositories' GitHub merged PRs from December 6 through 8 UTC with `v_pulls` by repository and number. Include [a stale open row](https://github.com/kixel-ai/quest/pull/1612) and [a missing row](https://github.com/kixel-ai/quest/pull/1650). Run the same comparison privately for host configuration. Recheck the counts before doing any repair.
- Trace mismatches through the webhook events and imported snapshots. Use the existing importer or delivery replay for confirmed gaps, retaining newer state. If an event was present but lost in selection, fix the selection and cover it with the observed ordering as a fixture. Check that replay twice leaves one merged PR and its expected attribution.
- Coordinate with the final import before its source is retired. Keep this a bounded verification of the affected window. No periodic repository scan.

## Related

- [Retire the Worker](/quest/m0/visibility/retire-cf-worker.md) - compares the frozen source and destination totals
