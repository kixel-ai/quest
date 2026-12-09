# [M] Carry forward passing reviews across trivial edits and mechanical land fixes

## Goal

Add a writer-only review carry-forward command (`quest review --carry <reviewed-sha> --reason <why>`) that posts a counting `quest review` status and hosted carry record on the current head when the incremental diff since an already-reviewed passing head is trivial or mechanical, allow `quest land` to re-queue verified deterministic mechanical fixes on `high`-risk PRs without widening `writerFault` to trust arbitrary App statuses, and add concise skill guidance in `assets/skills/review.md` and `assets/skills/iterate.md` on when to skip a full re-review for trivial edits.

Non-goals: allowing `--carry` on any non-writer contributor PR (preserving head-bound security passes), widening `writerFault` to trust LLM-authored App review statuses, or lowering the 2-seat cross-family review ladder on initial or substantive reviews (per [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing 1-line mechanical land-fixer commits on `high`-risk PRs bouncing back to full `/quest-iterate` + 2-seat review via `unreviewedHigh`, and maintainer request to add guidance to skip re-reviews for trivial follow-up edits):

- ✅ Add a writer-only carry-forward step (`quest review --carry <reviewed-sha> --reason <why>`) backed by `review-trust.ts` and hosted carry records + deterministic mechanical land-fixer verification + skill guidance in `assets/skills/review.md` and `assets/skills/iterate.md` (rejected: single-seat delta review on `high` PRs; skill guidance only without `review-trust.ts` support). Amended 2026-12-08 (maintainer): allow `low`/`medium` writer PRs to skip re-review on trivial post-review edits directly in `assets/skills/review.md` and `assets/skills/merge.md` now, while `high` PRs continue requiring `unreviewedHigh` / `quest review --carry` once this quest lands.
- ✅ Reconciles with [advise-stop-sender](/quest/m0/advise-stop-sender.md): writer-only `quest review --carry` supersedes the mandatory lowest-effort re-review round specifically for trivial/mechanical post-pass edits (formatting, typos, comments/docs tweaks, 1-line mechanical lint/export/route fixes, `quest check --fix`), while non-trivial nit refactors continue running the lowest-effort delta round.

Implementation notes:

1. **Writer-only CLI carry-forward & hosted sync (`packages/cli/src/review.ts`, `packages/core/src/github/review-trust.ts`, `packages/server`):**
   - Add `quest review --carry <reviewed-sha> --reason <why>` requiring a human/user token with write access to the base repository.
   - Refuse `--carry` on any PR whose author lacks write access to the base repository (so contributor heads can never bypass their head-bound security pass), if `<reviewed-sha>` is not an ancestor of `HEAD`, if `<reviewed-sha>` lacks a trusted passing `quest review` status with no open findings, or if the incremental diff raises the PR's risk tier.
   - Post the `quest review` commit status on `HEAD` naming the carried SHA and reason, record the carry line in PR `## Review`, and post a lightweight carry record linked to the original review run to `kixel.quest` so hosted `quest status` treats `HEAD` as covered rather than stale.
2. **Deterministic mechanical land-fixer carry-forward (`packages/cli/src/land-watch-fix.ts`, `packages/core/src/github/review-trust.ts`):**
   - Keep `writerFault` (`review-trust.ts:409`) strict: never accept arbitrary GitHub App review statuses, since the land daemon runs under an App token with read-only status permissions and a prompt-injected fixer diff on a `high`-risk PR must not bypass review.
   - Instead, support automated carry-forward in `review-trust.ts` + `land-watch-fix.ts` **only** when `HEAD`'s prior parent carries a trusted writer `quest review` pass AND the fixer's incremental diff is independently verifiable as deterministic mechanical output (e.g., byte-identical to `quest check --fix`, repo formatter, or `cargo hakari`/`nix/Cargo.nix` regeneration, or an explicit deterministic verify step), recorded cleanly without weakening `writerFault`. Non-deterministic LLM fixer edits on `high`-risk PRs continue requiring a writer review or `--carry`.
3. **Skill guidance (`assets/skills/review.md`, `assets/skills/iterate.md`):**
   - Document concisely what qualifies as a trivial post-review edit eligible for `quest review --carry` (formatting, typos, comments/docs tweaks, 1-line mechanical lint/export/route fixes, `quest check --fix`, generated lock/plan refreshes) versus edits that require a full or delta re-review (logic, API, state, concurrency, security, or behavioral test changes). Follow `assets/AGENTS.md` Prompting rules.
4. **Tests:**
   - Add unit tests in `test/review.test.ts`, `review-trust` tests, `test/land-fixer.test.ts`, and `packages/server` covering valid writer carry-forward, hosted status visibility, refusal on non-writer PRs / unreviewed ancestor / tier rise / App-posted review status, and deterministic mechanical land-fixer verification.

## Related

- [advise-stop-sender](/quest/m0/advise-stop-sender.md) - defines the lowest-effort nit-fix round that `--carry` supersedes for trivial/mechanical edits
