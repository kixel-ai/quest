# [S] Fix asked-decision PR attribution for coordinators

## Goal

Attribute each asked `DecisionRecord` in `packages/cli/src/decisions.ts` to the PR explicitly named in its local question text or header (keeping all question wording strictly host-local), dropping the checkout-branch fallback for non-branch-bound coordinator roles (`coordinating`, `merging`, `advising`, `auditing`) while preserving it for branch-bound roles (`planning`, `implementing`, `iterating`, `reviewing`, `breaking`, `classifying`), and recording `number: null` when a coordinator question names zero or multiple PRs.

Non-goals: changing question prompt wording or UX, sending question text or option labels off-host, deduplicating batched-dialog `answerMs` (split into [decision-dialog-id-server.md](/quest/m0/telemetry/decision-dialog-id-server.md) and [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md)), or backfilling historical decision rows whose transcripts lacked PR context.

## Plan

Decided 2026-12-12 (maintainer): ✅ parse explicit GitHub PR URLs from local question text/header first, drop the `pullAt()` checkout-branch fallback for non-branch-bound coordinator roles (`coordinating`, `merging`, `advising`, `auditing`), keep it for branch-bound roles (`planning`, `implementing`, `iterating`, `reviewing`, `breaking`, `classifying`), and leave `number: null` when a coordinator question names zero or multiple PRs (rejected: keeping branch fallback for coordinators; adding a new prompt metadata marker).

Currently `sessionDecisions()` (`packages/cli/src/decisions.ts:152`) derives every asked decision's PR solely from `pullAt()`, which reads `branchAt()` on the session's checkout. Because coordinator sessions (`/quest-run`, `/quest-yolo`, `/quest-merge`, `/quest-advice`) sit on `main` or another branch while asking about unrelated PRs, merge and triage decisions are systematically misattributed (unlike `unasked` PR-body posts at line 181, which already prefer `post.number`).

Implementation notes:

- In `packages/cli/src/decisions.ts`, extract distinct `https://github.com/<owner>/<repo>/pull/<n>` references from each local `Answer`'s `question` and `header` (matching the decision's `repository` case-insensitively and validating `<n>` against `pulls` when known).
- When a single matching PR URL is found, attribute `DecisionRecord.number` to it (never leaving the host with any question prose).
- When zero or multiple matching PR URLs appear, drop the `pullAt()` branch fallback for non-branch-bound coordinator roles (`coordinating`, `merging`, `advising`, `auditing`, recording `number: null`), while preserving `pullAt()` for branch-bound roles (`planning`, `implementing`, `iterating`, `reviewing`, `breaking`, `classifying`).
- Keep `firstSent()` behavior intact for newly recorded decisions; do not alter existing wire fields so this lands immediately with no `server-skew` wait.

Tests: unit tests in `test/decisions.test.ts` covering a coordinator session on branch `pr-A` asking about PR `B` (attributes to `B`), a coordinator question naming no PR or two PRs (attributes to `null`, not branch `pr-A`), a cross-repo PR URL (ignored for the unrelated repo), and branch-bound `implementing`, `planning`, and `breaking` sessions without a PR URL (still fall back to their checkout branch).

## Related

- [Expand server schema for decision dialogId and deduplicated dialog wait](/quest/m0/telemetry/decision-dialog-id-server.md) - companion batched-dialog `answerMs` deduplication
- [Surface decision convergence, auto-merge outcomes, and closed-unmerged spend in ClickHouse](/quest/m1/insight/operator-decisions-and-convergence.md) - downstream ClickHouse views reading `decisions`
