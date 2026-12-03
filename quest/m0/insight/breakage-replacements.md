# [S] A replaced PR stays with the fix that named it

## Goal

When another fix takes over a reported incident, the quality list shows only the replacement link belonging to the current fix, even when both fixes have the same PR number in different repositories.

## Plan

The [webhook writer](https://github.com/kixel-ai/quest/pull/1259) reads a named incident's prior `replaces_repository` and `replaces` and fills missing fields from them. It never reads the prior fix's repository or number. The [parked review](https://github.com/kixel-ai/quest/pull/1140) identified the distinction between an incident's first report and a particular fix's replacement link.

In `packages/server/src/webhook.ts`, compare the whole fix identity and treat both replacement fields as a pair. A different fix supplies its own pair or clears both fields. Preserve the incident's earliest observation and its reported finder when the new line leaves the finder out. Apply merge chronology so a redelivered older fix cannot restore its replacement. The key remains scoped to the culprit repository. Check the equivalent fix change in the historical breakage fold in `backfill.ts`.

Drive two signed merges naming the same incident through the handler with a real ClickHouse database. Give the fixes the same number in different admitted repositories. Let the first name a replaced fix in a third admitted repository and verify that pair before delivering the second fix with no replacement. Verify the current fix, both null replacement fields, and the original observation time in `v_escaped_bugs`. Replay each delivery in reverse order. Repeat with an explicit replacement on the second fix and a same-repository historical import.

Use the [reported discovery example](https://github.com/kixel-ai/quest/issues/1234) in the existing replay check. Report on day 2 with a reviewer finder and open the closing fix on day 9 without a finder. Verify the effective date, reviewer and seven-day escape result against day 2. The webhook already reads and preserves those fields for a named incident.

## Waiting

- Maintainer: The merged-fix webhook already carries forward the earliest incident time and omitted finder. Should the original closing-fix report stay open? ([issue 1234](https://github.com/kixel-ai/quest/issues/1234))
  - Close as covered (Recommended) - the webhook implements the requested behavior and the replacement quest already exercises discovery through redelivery.
  - Keep open for the day-2/day-9 check - gives that exact escape-window and reviewer example its own tracking until the replacement quest lands.

## Related

- [Cross-repository culprits](/quest/m0/insight/cross-repo-culprits.md) - repository admission and rename-safe links.
