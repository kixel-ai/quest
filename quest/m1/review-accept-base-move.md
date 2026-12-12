# [S] Persist quest review --accept rulings across base movement

## Goal

Persist a maintainer's `quest review --accept` ruling against the locked round, head, and finding identity so it survives base-branch movement and carries into the next review on the moved base, without publishing a passing review status for an unreviewed base.

Non-goals: certifying a moved base directly when the head SHA is unchanged, re-introducing `RISK.md` classification checks removed by `/quest/m1/delete-risk-classification.md`, or fixing Claude session-hook attribution (tracked in `/quest/m0/claude-delegated-session-hook.md`).

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1872`): ✅ persist `--accept` per locked round/finding and carry it into the next review on the moved base without certifying an unreviewed base (rejected: letting `--accept` certify a moved base directly whenever the diff is unchanged; closing the `--accept` part after `RISK.md` deletion).

Verified in code (`packages/cli/src/review.ts:3609-3626,4088,4155-4163`): `delete-risk-classification.md` deletes `RISK.md` and `classify()` (eliminating `"no round classified"`), leaving `--accept`'s strict check requiring exact `mergeBase`, `baseRef`, and `head` match against the last round.

Implementation (`packages/cli/src/review.ts`, `test/review-accept.test.ts`):
1. **Separate finding acceptance from base certification:**
   - When the maintainer invokes `quest review --accept` for a locked round, record the decision against that locked round, head, and finding identity even if `origin/<base>` has moved since the round ran.
   - Do not publish a passing review commit status for the moved/unreviewed base from `--accept` alone.
2. **Carry into the next review on the moved base:**
   - On the subsequent review against the moved/merged base, reuse the recorded acceptance automatically only when the relevant PR diff and review instructions/trust context still match; if the moved base changed review instructions or relevant context, present the prior acceptance as context and require current review verification.
   - Preserve the existing security-finding exclusion: `Security pass:` findings remain non-acceptable and are never accepted or carried across base movement.
3. **Verification (`test/review-accept.test.ts`):**
   - Unrelated base move after a locked round: `--accept` persists cleanly without publishing a passing status for the unreviewed base, and the subsequent review carries the accepted finding.
   - Base move changing relevant review instructions/context: prior acceptance is shown as context and does not silently auto-certify the moved base.

## Required

- [Delete RISK.md and low/medium/high risk classification from quest](/quest/m1/delete-risk-classification.md) - removes `RISK.md` and `classify()` so `--accept` no longer depends on risk-classification state
- [Fix intermittent Claude session-hook attribution failures in delegated T3 sessions](/quest/m0/claude-delegated-session-hook.md) - other half of `#1872`

## Closes

- [#1872](https://github.com/kixel-ai/quest/issues/1872)
