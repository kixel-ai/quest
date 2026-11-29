# [S] Stale contributor claims stop hiding their quests

## Goal

A quest claimed by a PR whose author lacks write access, and left untouched, no longer drops out of `quest unblocked --unclaimed` for good: the maintainer sees such claims and can release or take them over without closing PRs one by one.

## Plan

Found 2026-11-28: in a `/quest-run` of kixel-ai/rind, one read-only contributor's fork PRs held 56 quest claims, many 9 to 20 days stale. `quest start` lets a fork claim by design (contributors run the binary, decided 2026-11-13 in `/quest/README.md`), and the only release today is closing the PR or `quest start --release`, which refuses a claim with work on it. The guide's "Offer to take over stale claims" gives no path for a contributor's claim.

Decided 2026-11-28 (`/quest-run` coordinator, taking the recommendation while the maintainer was afk): list them for takeover. `quest unblocked --unclaimed` reports contributor-held quests apart from other claims, with each PR's last activity, and `/quest-run` asks once per author whether to take their quests over, as the guide's Contributors takeover describes (building on their commits, never closing a PR just to restart) (rejected: contributor claims never hold, which lets writers duplicate active work; leaving claims as they are).
