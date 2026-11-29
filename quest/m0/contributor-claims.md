# [S] Stale contributor claims stop hiding their quests

## Goal

A quest claimed by a PR whose author lacks write access, and left untouched, no longer drops out of `quest unblocked --unclaimed` for good: the maintainer sees such claims and can release or take them over without closing PRs one by one.

## Plan

Found 2026-11-28: in a `/quest-run` of kixel-ai/rind, one read-only contributor's fork PRs held 56 quest claims, many 9 to 20 days stale. `quest start` lets a fork claim by design (contributors run the binary, decided 2026-11-13 in `/quest/README.md`), and the only release today is closing the PR or `quest start --release`, which refuses a claim with work on it. The guide's "Offer to take over stale claims" gives no path for a contributor's claim.

## Waiting

- Maintainer: how should a contributor's stale claim stop holding its quest?
  - List them for takeover (Recommended) - `quest unblocked --unclaimed` reports contributor-held quests separately with their PR's age, and `/quest-run` asks once per author whether to take their quests over, commenting on and closing the PRs it picks; keeps contributor claims meaningful while they are active
  - Contributor claims never hold - only a claim from an account with write access drops a quest, so writers may duplicate a contributor's active work
  - Leave claims as they are - the maintainer closes stale contributor PRs by hand
