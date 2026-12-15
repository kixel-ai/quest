# [S] Fall back to the backup reviewer when a seat declines to review

## Goal

When a `quest review` seat's reply throws `UnreviewedError` with `reviewed=false` (such as a model safety refusal on a security or sandbox assessment), fall through to the level's backup reviewer seat (`agy` `gemini-4-neon`) the same way an unavailable seat does, instead of failing the whole review. Record the skipped seat and the refusal's rationale in the round, and still fail when the backup seat also declines or the level has no unused seat.

Non-goals: retrying the same seat, rewording the prompt to evade a refusal, or falling through on `missing reviewed`, `invalid reviewed`, or `score=0 with no findings`, which stay failures.

## Plan

Decided 2026-12-14 (maintainer, [kixel-ai/quest#2116](https://github.com/kixel-ai/quest/pull/2116#issuecomment-7720163583)): ✅ track fallback for `reviewed=false` after Codex declined to review the `quest break` sandbox changes (rejected: only working around it with `--model gemini-4-neon` by hand).

- In `packages/cli/src/review.ts`, give the `reviewed=false` case a distinct type (or reason) that the seat fallthrough treats like `ReviewerUnavailableError` (see `skipFor` and `passedReason`), so only an explicit decline moves to the backup seat.
- Keep the refused seat's rationale in the round's skip record (`Skip.detail` in `packages/cli/src/review.ts`, surfaced by `roundLines` and `--json`), and serialize `reviewed.skipped` in `reviewRun` (`packages/cli/src/review-record.ts`) and `ReviewedRun` (`packages/core/src/core/reviews.ts`) so the published Kixel Quest run records why the seat was replaced (the PR-body `## Review` section is legacy).

Tests: unit tests with fake reviewers covering a `reviewed=false` seat falling over to the backup seat, the backup seat also declining, `missing reviewed` still failing, and `reviewRun` / `ReviewedRun` serialization of the skipped seat and rationale.
