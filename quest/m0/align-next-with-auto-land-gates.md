# [S] Align quest next triage with quest pr land --auto gates

## Goal

Align `quest next` (`triage()`) with `quest pr land --auto` (`LAND_GATES` / `auto_land`) so breaking PR titles become `ask_human` (`breaking`), unattested non-exempt reviews become `dispatch_review` (instead of `merge_candidate` with `judge`), and verified `Maintainer decision: land <sha>` comments clear those pick-only blockers.

## Plan

Decided 2026-12-27 (triage, `/quest-import` of [#2872](https://github.com/kixel-ai/quest/issues/2872)): ✅ align `triage()` in `packages/core/src/pr-policy.ts` with `LAND_GATES` / `auto_land` (rejected: treating `--auto` refusals as `ask_human` in `/quest-run`, which wastes a round per PR and leaves `quest next` wrong for other readers; routing unattested counted reviews to `ask_human`, which forces human intervention when a fresh review can attest `askFirst: []` and land autonomously).

Implementation:

- **Expose `breaking` in `TRIAGE_BLOCKERS` and `quest next --back` (`packages/core/src/pr-policy.ts:34-90`, `packages/cli/src/pr/back.ts:42-44`):**
  - Move `"breaking"` from the land-only `PrBlockerCode` union (`packages/core/src/pr-policy.ts:79-90`) into `TRIAGE_BLOCKERS` (`packages/core/src/pr-policy.ts:34-77`), so `REASON_CODES` in `packages/cli/src/pr/next/action.ts:36` picks it up automatically.
  - Add `"breaking"` to the pick-only reason list in `ready()` (`packages/cli/src/pr/back.ts:42-44`) so reviewed breaking PRs waiting only for a merge pick stay in `heldReady` under `quest next --back`.
- **Plumb PR `title`, lazy `landPick`, and lazy `exempt` into `TriageFacts`:**
  - Add `title`, `landPick`, and `exempt` to `TriageFacts` in `packages/core/src/pr-policy.ts:201-218` (matching `LandFacts` at `packages/core/src/pr-policy.ts:159-163`).
  - Add `title` to `OpenPull` in `packages/core/src/forge.ts:291-310`, select `title` in the `quest next` GraphQL queries (`FIELDS` / `openPullFilesAndPulls()` in `packages/github/src/files.ts:34-48,439-477` and `OPEN_FIELDS` / `openPull()` in `packages/github/src/claims.ts:15-34` for `quest next <pr>`), and populate it in `packages/cli/src/pr/writes.ts:50-68` and test fixtures.
  - Wire `title`, `landPick`, and `exempt` through `PullState` (`packages/cli/src/pr/next/gather.ts:33-64`) and `classify()` (`packages/cli/src/pr/next/classify.ts:36-69`).
  - Protect GraphQL/REST quota: in `packages/cli/src/pr/next/gather.ts`, call `landPicked()` (`packages/github/src/signals.ts:523-536`) lazily **only** when `breaking`, `ask_first`, or `decisions_pending` would otherwise trip (matching `packages/cli/src/pr/hold.ts:579-595` via `pickNeeded()` at `packages/core/src/pr-policy.ts:404-408`), never unconditionally on every open PR. Likewise evaluate non-park `auto_land` exemptions (branch syncs, `retire/*`, and `passExempt` bot-only PRs on unprotected paths, matching `packages/cli/src/pr/landing-gates.ts:90-125`) lazily only when a PR would otherwise trip the unattested-review rule.
- **Align `triage()` and `covered()` with `auto_land` (`packages/core/src/pr-policy.ts:763-819`, `packages/cli/src/review/covered.ts:47-57`):**
  - **Breaking title:** when `BREAKING.test(title)` matches (`packages/core/src/pr-policy.ts:268,392-395`) and `!orchestrator && !facts.landPick`, trip `ask_human` with `breaking`.
  - **Unattested review (including stale + trivial edits):** whenever `attested == null` (both counted reviews with `record?.askFirst == null` and stale reviews followed by `facts.trivial` edits, which `reviewAttestation()` in `packages/github/src/review-trust.ts:456-468` leaves unattested), route to `dispatch_review` (instead of `merge_candidate` with `ASK_FIRST_GATES` in `judge`) unless `parks`, `facts.exempt`, or `facts.landPick` is set. Keep this active even when `orchestrator === true` (matching `LAND_GATES.ask_first` at `packages/core/src/pr-policy.ts:385-390`, which refuses `gates === null` before filtering by `orchestratorDecisions` because `trust_boundary` still requires a human pick).
  - **Prevent `quest review --if-needed` skip loop (`packages/cli/src/review/covered.ts:47-57`):** update `covered()` to return `null` whenever `askFirst == null` (including a counted review with `record.askFirst === null` or a stale + `trivialEdits` head) so `/quest-review` actually runs a fresh review and records the attestation instead of exiting `next done: no round ran` and looping `dispatch_review` indefinitely.
  - **Verified land pick (`PICK_CLEARS`):** when `facts.landPick` is true, clear `decisions_pending`, `ask_first`, and `breaking` (matching `PICK_CLEARS` at `packages/core/src/pr-policy.ts:402-408` and `LAND_ORDER.auto_land` at `packages/core/src/pr-policy.ts:424-441`).
- **Docs & tests:**
  - Update `docs/pull-requests/next.md:21-48` (`merge_candidate`, `dispatch_review`, and `ask_human` rows, plus the unattested `judge`, `breaking`, and `Maintainer decision: land <sha>` descriptions).
  - Update existing `triage()` expectations for unattested and stale + `trivial` reviews in `packages/core/test/pr-policy.test.ts:108-119,419`.
  - Add unit and end-to-end tests in `packages/core/test/pr-policy.test.ts` and `packages/cli/test/` covering:
    - breaking title (`ask_human` with `breaking`, and kept in `heldReady` by `back()` in `packages/cli/src/pr/back.ts`),
    - breaking title on an `orchestratorDecisions: true` repo (`merge_candidate`),
    - unattested counted review and stale + `trivial` edit (`dispatch_review`, including on `orchestratorDecisions: true`),
    - `covered()` returning `null` for unattested counted reviews and stale + trivial edits so `quest review --if-needed` runs,
    - `quest-park/*` and `exempt` (sync / `retire/*` / bot-only on unprotected paths) PRs not sent to `dispatch_review`,
    - verified `Maintainer decision: land <sha>` clearing `breaking`, `ask_first`, and `decisions_pending` pick-only blockers,
    - lazy `landPicked()` in `gather.ts` is not called when no `PICK_CLEARS` gate would trip.
  - Run `just check` and `just test`.

## Closes

- https://github.com/kixel-ai/quest/issues/2872

## Related

- [Require verified quest review coverage on all non-exempt PR landings](/quest/m0/require-review-status-on-land.md) - also touches triage() / trivial post-review edit alignment
