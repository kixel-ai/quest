# [S] Fall back to the backup reviewer when a seat declines to review

## Goal

When a `quest review` seat's reply throws `UnreviewedError` with `reviewed=false` (such as a model safety refusal on a security or sandbox assessment), fall through to the level's backup reviewer seat (`agy` `gemini-4-neon`) the same way an unavailable seat does, instead of failing the whole review. Record the skipped seat and the refusal's rationale in the run's skip record (`roundLines` and `--json`), and still fail when the backup seat also declines or the level has no unused seat.

Non-goals: retrying the same seat, rewording the prompt to evade a refusal, adding a `skipped` field to the Kixel Quest `ReviewedRun` wire schema (which requires a separate server-first migration and deploy-gated sender), or falling through on `missing reviewed`, `invalid reviewed`, or `score=0 with no findings`, which stay failures.

## Plan

Decided 2026-12-14 (maintainer, [kixel-ai/quest#2116](https://github.com/kixel-ai/quest/pull/2116#issuecomment-7720163583)): ✅ track fallback for `reviewed=false` after Codex declined to review the `quest break` sandbox changes (rejected: only working around it with `--model gemini-4-neon` by hand).

- In `packages/cli/src/review.ts`, give the `reviewed=false` case a distinct error type that survives `reviewWith` and is handled by the seat fallthrough like `ReviewLimitError` (passing over only that model, not the whole harness, and returning `null` from `passedReason` so no new `PASSED_REASONS` wire value is needed), so only an explicit decline moves to the backup seat.
- Keep the refused seat's rationale in the run's skip record (`Skip.detail` via `skipFor`, surfaced by `roundLines` and `--json`); leave `reviewRun` / `ReviewedRun` unchanged in this quest so it ships CLI-only in one PR (the PR-body `## Review` section is legacy).

Tests: unit tests with fake reviewers covering a `reviewed=false` seat falling over to the backup seat (with the refusal rationale in `skipped`), the backup seat also declining, and `missing reviewed` still failing.
