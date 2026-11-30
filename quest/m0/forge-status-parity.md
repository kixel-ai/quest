# [S] Forge status answers what quest's GitHub read does

## Goal

For a GitHub repository, `quest status <pr>` read through Kixel Quest prints the same `review-record`, `risk`, and `author` lines as `QUEST_FORGE=github quest status <pr>`, on both the live and the indexed path of `POST /forge/status`.
Today the Worker replaces the review and risk attestation that the GitHub read found with its own lookup of uploaded runs (`rounds.counted` in `src/reads.ts`), and nulls both when no upload qualifies. On [kixel-ai/rind#1209](https://github.com/kixel-ai/rind/pull/1209), Kixel Quest answered `review-record -` and `risk -` where GitHub answered `current … local-review` and `medium current - -`. `/quest-merge` reads those lines to decide whether a review counts.
Non-goal: the [GitHub proxy](/quest/m0/github-proxy.md) rework.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` closing kixel-ai/quest's `/quest-run`): ✅ plan Kixel Quest's side of [kixel-ai/quest#1038](https://github.com/kixel-ai/quest/pull/1038), whose CLI tests require the exact lines from both backends (rejected: dropping it and reading with `QUEST_FORGE=github` when it matters).

- Caused by the earlier change: its posted-only lookup clears the incoming review and risk when no upload qualifies. Since the earlier change adopted quest's newer reader, that incoming answer already comes from a trusted GitHub commit status.
- Return and index the GitHub status reader's `reviewRecord` and `risk` unchanged on both paths; uploaded runs feed only cards and the queue's accounting, never these fields, so an upload's classifier tier never replaces what GitHub's status says.
- `author` (the PR author's login and whether they can push, added by [kixel-ai/quest#1036](https://github.com/kixel-ai/quest/pull/1036)) comes with the pin: pin `quest` in `package.json` to a kixel-ai/quest `main` commit at or after #1036 if the pin predates it, and have the indexed path carry it too.
- Once this deploys, kixel-ai/quest#1038's `## Waiting` item clears.

Tests: a passing commit status with no upload, a failing status beside an older uploaded pass, and an author without write access, each answered the same through the live path, the indexed path, and direct GitHub.
