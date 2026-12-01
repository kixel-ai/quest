# [M] Records name their repository and PR from the first request

## Goal

Each session's record names the repository and the branch or PR it works toward from its first request, kept on the host when the session starts, so a session whose checkout is deleted before its record is built or resent still counts toward its repository and PR, in `quest usage` and in what the sender posts.

## Plan

Decided 2026-11-30 (maintainer, /quest-run): keep this quest.

Split out of the sessions quest, whose PR [kixel-ai/quest#1083](https://github.com/kixel-ai/quest/pull/1083) made records carry routing and left this part of its Goal undone. Today a record's repository comes from resolving the session's checkout when the record is built, and its PR from the branch its transcript names, so a deleted worktree drops the session from `quest usage`'s repository totals.

- Keep what the session starts in (its checkout's base repository, branch, and quest) beside its routing in the state `packages/cli/src/routing.ts` keeps, written by a session-start hook, and read it in `buildRecords` before resolving the checkout.

Tests: a session whose checkout is deleted after its first request counts toward the repository and PR it started on; one whose checkout survives counts as before.
