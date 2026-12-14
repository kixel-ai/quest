# [M] Cross-host review checkpoint, monotonic level floor, and stall tracking

## Goal

Extend local checkpoint enforcement ([kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499), Round 1+ in [kixel-ai/quest#1715](https://github.com/kixel-ai/quest/pull/1715)) across sessions and hosts via Kixel Quest's posted review runs (`/api/query` results merged with `.git/quest/review/`), so host changes, base merges, or session restarts never reset a PR's stall trajectory, highest review level, or checkpoint lock—and report per-seat score calibration/drift alongside 7-day escapes in `quest query`.

Non-goals: posting `disputes`, finding `body`, and round `notes` (split into post-review-disputes.md); blocking clean 0-open-finding rounds on numeric score (dropped to stay aligned with `assets/skills/review.md`'s `don't block on score`); or adding a lowest-effort nit-fix review round (dropped; `--carry` and trivial-edit skipping in [kixel-ai/quest#1634](https://github.com/kixel-ai/quest/pull/1634) cover post-pass mechanical edits).

## Plan

Split and amended 2026-12-10 (maintainer, `/quest-plan` backlog audit) from the former `quest/m0/advise-stop-sender.md`:

- ✅ **Drop `< 9/10` pass-blocking and the nit-fix review round:** keep 0-open-finding rounds passing regardless of numeric score (reconciling with `assets/skills/review.md`: `don't block on score`, `7 to 9 lands after the findings are fixed`), and drop the lowest-effort `H1..H2` nit-fix round now that `--carry` and trivial-edit skipping landed in `#1634` (rejected: stalling clean 8/10 rounds; keeping a separate nit-fix review round).
- ✅ **Add `>= 9/10` upper-bound sanity invariant and update `SCALE`:** own `SCALE` (`packages/cli/src/review.ts:2749-2751`, updating it so `9/10` means only `low`/mechanical nits remain and `10/10` lands as-is rather than `7 to 9 lands after the findings are fixed`) and add a check in `verdict()` (`packages/cli/src/review.ts:2539-2628`) rejecting any reviewer reply claiming `score >= 9` while still reporting an open `high` or `medium` finding, so scores cannot inflate past open blocking findings (while still letting a 0-open-finding round at `<= 8/10` pass cleanly).
- ✅ **Score-progress stall rule on open-finding rounds:** judge stall progress across sessions and hosts when a gating seat still holds open blocking findings (never stalling a seat with zero open blocking findings): declare a stall whenever a gating seat with open blocking findings fails to improve its score over its previous round (`score <= previous_score`) or keeps an unresolved dispute open past tiebreaker arbitration, and lock under `QUEST_USER_ASKED=1` (honoring the 2-round unlock window once authorized, with only a new `redesign` or `high`/irreversible-loss hand-back locking earlier).

This decision authorizes the edits needed in `assets/skills/review.md`, `assets/skills/iterate.md`, and `README.md`.

Implementation design:

- **Cross-session state:** read the PR's posted review runs (`level`, `disputes`, `rulesVersion`, per-seat scores, findings) from Kixel Quest via `/api/query` as `packages/cli/src/writers.ts` does and merge them with `.git/quest/review/`, persisting per-round `score` and `level` locally so session/host resets never clear trajectory or checkpoint locks.
- **Monotonic level floor:** compute effective review level as `max(exploredLevel, highestLevelEverRunOnPr)` comparing by index in `SIZES` (`XS`..`XL`, skipping absent/null posted values; `higher()` in `packages/cli/src/models.ts` already compares by index), so a later head never drops to a lower review level even if its diff shrinks or reclassifies lower.
- **Score drift (`quest query`):** emit per-seat score distributions alongside 7-day escapes.

Tests: verdict parser rejects `score >= 9` with any open `high`/`medium` finding while allowing a 0-open-finding round at `8/10` to pass; converging PRs (`5 -> 7 -> 8 -> clean`) run past 3 rounds without stalling; flat/regressing scores on open-finding rounds (`7 -> 7` or `7 -> 6`) stall across session/host resets and lock behind `QUEST_USER_ASKED=1`; an authorized 2-round window honors both rounds; unresolved `redesign` still locks even with zero open findings; effective level compares posted levels by index (`XL` above `L`); `quest query` reports per-seat score calibration.

- ✅ [Save checkpoint state with each reviewed run](https://github.com/kixel-ai/quest/pull/2057#issuecomment-7684195242). A pending acceptance carries the preceding lock and its interim GitHub status. Verify the following status before unlocking. Rejected asking again on ambiguous histories because it can shorten an authorized window.

## Waiting

- Warehouse: after [0049](https://github.com/kixel-ai/quest/pull/2047) and [the reader migration](https://github.com/kixel-ai/quest/pull/2059) settle, move the staged review checkpoint SQL to the next contiguous migration. Land the receiver separately with `checkpoint` under `Unsent`.
- Receiver rollout: deploy the visibility server and legacy Worker with the expanded parser before releasing the sender. Verify the deployed revisions and run `quest query "SELECT checkpoint, review_status FROM v_review_runs LIMIT 0"`. Only then enable checkpoint posts and reads, remove the `Unsent` entry and run the skew check against the landed receiver.
