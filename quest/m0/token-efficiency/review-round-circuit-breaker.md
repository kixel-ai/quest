# [M] Add non-locking Round 3+ review-stall escalation in quest review and quest next

## Goal

Stop autonomous 4–17 round review spirals (8.1% of PRs consuming 22.8% of reviewed-PR spend while still suffering 14.4–25.6% 7-day escape rates) by printing a non-locking `next escalate` step in `quest review` and routing stalled PRs to `ask_human` (`review_stall`, held under `/quest-afk`) in `quest next` after Round 3 with open findings or when a finding carries across 2 consecutive rounds.

Non-goals: reintroducing branch-locking review checkpoints, `--unlock`, `QUEST_AFK_UNLOCK`, or `quest advise` (all permanently retired in [PR #2496](https://github.com/kixel-ai/quest/pull/2496)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after 30-day ClickHouse data showed PRs at 4+ rounds burn `$18.6K/mo` and PRs at 5+ rounds average `$49.06` with a 25.6% 7-day escape rate vs `$5.44` and 2.5% at 1 round): ✅ emit a non-locking `next escalate` in `quest review` and route stalled PRs to `ask_human` (`review_stall`, `decidable: false`) in `quest next` after Round 3 with open findings or a finding carried across 2 consecutive rounds (rejected: warning-only without a `quest next` gate; keeping uncapped rounds).

Implementation:

- **Detect stall in `quest review` (`packages/cli/src/review/review.ts`, `packages/cli/src/review/report.ts`, `packages/cli/src/review/types.ts`)**:
  - Mark a round with open findings as `stalled` (with a plain `stallReason`) when either (a) any seat with open findings has reached 3+ consecutive open-finding rounds since the session start or the newest write-access PR comment (`shared.writers`, matching `quest next`'s maintainer-comment reset so the two commands never disagree after a maintainer says to continue), or (b) any open finding on the current round was carried forward from an earlier finding that was itself carried (2+ consecutive rounds unresolved after the last reset).
  - In `nextStep()` (`packages/cli/src/review/report.ts:11-22`), emit `next escalate: <reason>; stop iterating and ask the maintainer whether to change approach, accept findings, or drop the PR` instead of `next respond`, and expose `stalled` and `stallReason` in `quest review --json` (`packages/cli/src/review/types.ts`).
  - Keep exit code `0` and the normal failing `quest review` status with **no** lock file, so a maintainer or explicit rework can still run another round or `--accept` or `--new` without unlock flags.
- **Route stalled PRs to `ask_human` in `quest next` (`packages/cli/src/pr/next.ts`, `packages/cli/src/pr/status.ts`)**:
  - Add `"review_stall"` to `REASON_CODES` in `packages/cli/src/pr/next.ts:81-127`.
  - In `gather()` (`packages/cli/src/pr/next.ts:740-845`), add one batched `prState({ pulls })` call (degrading cleanly when `PrStateUnavailableError` or no ingest token is configured) for unsettled open PRs with failing `quest review` (`open_findings`) so `classify()` receives their verified `progress.attempts`.
  - Count consecutive open-finding review attempts (or a finding carried across ≥2 consecutive attempts) since the last passing attempt, `--new` session reset, or newest maintainer comment on the PR. When stalled (`>= 3` open attempts or a finding open across `>= 2` carries), classify the PR in `classify()` as `ask_human` with `reasons: [reason("review_stall", detail), ...faults]` and `decidable: false` so `/quest-afk` holds it for `/quest-back` instead of dispatching another `/quest-iterate`.
  - Once a maintainer posts a comment (direction/rework/override), accepts findings, or closes the PR, the stall clears for the next round.
- **Skills, docs & tests**: update `packages/cli/assets/skills/review.md` (handle `next escalate` by stopping and asking/checkpointing instead of looping), `packages/cli/assets/skills/run.md` (`review_stall` under `ask_human`), and `docs/review.md` (replace `"Rounds are not capped"` with the non-locking Round 3 escalation rule); add tests in `packages/cli/test/review*.test.ts` and `packages/cli/test/next.test.ts` covering Round 3 open-finding escalation, 2-carry escalation, maintainer-comment clearance, and `/quest-afk` holding `review_stall`.

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - touches `review.ts` and `report.ts` dispositions
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - touches `next.ts` `pr-state` batching
