# [S] Fix asked-decision PR attribution for coordinators

## Goal

Attribute each asked `DecisionRecord` in `packages/cli/src/decisions.ts` to the PR explicitly named in its local question text or header (keeping all question wording strictly host-local), falling back to the session checkout's branch only for non-coordinator roles (`implementing`, `iterating`, `reviewing`) and recording `number: null` when a coordinator question names zero or multiple PRs.

Non-goals: changing question prompt wording or UX, sending question text or option labels off-host, deduplicating batched-dialog `answerMs` (split into [decision-dialog-id-server.md](/quest/m0/telemetry/decision-dialog-id-server.md) and [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md)), or backfilling historical decision rows whose transcripts lacked PR context.

## Plan

Decided 2026-12-12 (maintainer): ✅ parse explicit GitHub PR URLs from local question text/header first, fall back to `pullAt()` (checkout branch) only for non-coordinator roles, and leave `number: null` when a coordinator question names zero or multiple PRs (rejected: keeping branch fallback for coordinators; adding a new prompt metadata marker).

Currently `sessionDecisions()` (`packages/cli/src/decisions.ts:152`) derives every asked decision's PR solely from `pullAt()`, which reads `branchAt()` on the session's checkout. Because coordinator sessions (`/quest-run`, `/quest-yolo`, `/quest-merge`, `/quest-advice`) sit on `main` or another branch while asking about unrelated PRs, merge and triage decisions are systematically misattributed (unlike `unasked` PR-body posts at line 181, which already prefer `post.number`).

Implementation notes:

- In `packages/cli/src/decisions.ts`, extract distinct `https://github.com/<owner>/<repo>/pull/<n>` references from each local `Answer`'s `question` and `header` (matching the decision's `repository` case-insensitively and validating `<n>` against `pulls` when known).
- When a single matching PR URL is found, attribute `DecisionRecord.number` to it (never leaving the host with any question prose).
- When zero or multiple matching PR URLs appear, fall back to `pullAt()` only if `record.role` is a branch-bound worker role (`implementing`, `iterating`, `reviewing`); otherwise record `number: null`.
- Keep `firstSent()` behavior intact for newly recorded decisions; do not alter existing wire fields so this lands immediately with no `server-skew` wait.

Tests: unit tests in `test/decisions.test.ts` covering a coordinator session on branch `pr-A` asking about PR `B` (attributes to `B`), a coordinator question naming no PR or two PRs (attributes to `null`, not branch `pr-A`), a cross-repo PR URL (ignored for the unrelated repo), and an implementing/iterating session without a PR URL (still falls back to its checkout branch).

## Related

- [Expand server schema for decision dialogId](/quest/m0/telemetry/decision-dialog-id-server.md) - companion batched-dialog `answerMs` deduplication
- [Surface decision convergence and closed-unmerged spend in ClickHouse](/quest/m1/insight/operator-decisions-and-convergence.md) - downstream ClickHouse views reading `decisions`
