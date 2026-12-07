# [M] Carry forward passing reviews across trivial edits and mechanical land fixes

## Goal

Add a writer-only review carry-forward command (`quest review --carry <reviewed-sha> --reason <why>`) that posts a counting `quest review` status on the current head when the incremental diff since an already-reviewed passing head is trivial or mechanical, let `quest land` use it to re-queue verified mechanical fixes on `high`-risk PRs without resetting full 2-seat reviews, and add clear skill guidance in `assets/skills/review.md` and `assets/skills/iterate.md` on when to skip a full re-review for trivial changes.

Non-goals: weakening security passes on non-writer contributor PRs, lowering the 2-seat cross-family review ladder on initial or substantive reviews (per [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)), or allowing non-trivial behavioral changes to skip review.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing 1-line mechanical land-fixer commits on `high`-risk PRs bouncing back to full `/quest-iterate` + 2-seat review via `unreviewedHigh`, and maintainer request to add guidance to skip re-reviews for trivial follow-up edits):

- ✅ Add a writer-only carry-forward step (`quest review --carry <reviewed-sha> --reason <why>`) backed by `review-trust.ts` + `quest land` mechanical-fix support + skill guidance in `assets/skills/review.md` and `assets/skills/iterate.md` (rejected: single-seat delta review on `high` PRs; skill guidance only without `review-trust.ts` support).

Implementation notes:

1. **CLI & review trust (`packages/cli/src/review.ts`, `packages/core/src/github/review-trust.ts`):**
   - Add `quest review --carry <reviewed-sha> --reason <why>` (requiring write access to the base repository).
   - Verify `<reviewed-sha>` is an ancestor of `HEAD`, already carries a trusted passing `quest review` status on the PR with no open findings, and matches the PR's current risk tier (refuse if the incremental diff introduces a higher risk tier, touches untrusted contributor code without a security pass, or fails a basic sanity bound).
   - Post the `quest review` commit status on `HEAD` referencing the carried SHA and reason, and record the carry-forward line in the PR body's `## Review` section so `quest status` and `quest merge` treat `HEAD` as covered.
2. **Merge-queue land fixer (`packages/cli/src/land-watch-fix.ts`, `packages/cli/src/land-fixer.ts`):**
   - When the land fixer produces a verified mechanical fix (e.g. formatting, lint/unused-export removal, route-registry entry, `cargo hakari` / generated build plan refresh, `quest check --fix`) on a `high`-risk PR whose prior head had a trusted passing review, post the carry-forward review status on the fixed head instead of failing `unreviewedHigh` and bouncing the PR back to `/quest-iterate`.
   - Refuse carry-forward if the fixer's diff rises in risk tier or fails checks; hand back as before.
3. **Skill guidance (`assets/skills/review.md`, `assets/skills/iterate.md`):**
   - Document concisely what qualifies as a trivial post-review edit eligible for `quest review --carry` (formatting, typos, comments/docs tweaks, 1-line mechanical lint/export/route fixes, `quest check --fix`, generated lock/plan refreshes) versus edits that require a full re-review (logic, API, state, concurrency, security, or behavioral test changes). Follow `assets/AGENTS.md` Prompting rules to keep wording brief.
4. **Tests:**
   - Add tests in `test/review.test.ts` (or `review-trust` unit tests) and `test/land-fixer.test.ts` covering valid carry-forward, rejection on unreviewed base SHA / non-ancestor / tier rise / contributor head, and `high`-PR mechanical fix re-queueing.
