# [M] Fail quest review closed on API/policy errors, unread seats, and partial single-harness runs

## Goal

Fail `quest review` closed whenever a reviewer seat hits an API, auth, or content-policy error or fails to read the head—never saving a score-0 round, printing `next done`, or stamping `security clear`—and block single-harness (`--harness`) runs from posting a passing or `security clear` commit status on a multi-seat review level.

Non-goals: failing over a content-policy refusal (`403`) to another provider, adding schema-only JSON repair turns for malformed verdicts (tracked in `/quest/m1/review-verdict-repair.md`), or silently rewriting historical GitHub statuses or ClickHouse review records.

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1921`): ✅ fail closed on API/policy errors and unread seats—rejecting failed Turn 1 runs and unread/score-0 verdicts, aborting on HTTP 403 without cross-provider failover, and blocking single-harness runs from certifying multi-seat PRs (rejected: failing over 403 to the next ladder entry; deferring single-harness multi-seat status guards).

Verified root cause (`packages/cli/src/review.ts:1249-1323,2619-2711,3038-3045,4847-4864,5145-5300`, `packages/cli/src/review-record.ts:236-245,897-903`):
1. On a first-session round (`!same`), Turn 1 (`/code-review`) hit `API Error: 403 ... permission_denied` and exited `0` without `is_error: true`, so `claude.reader()` let `step(reviewer.review(...), "review")` succeed.
2. Turn 2 (`reportPrompt`) obeyed "Read no files" and emitted schema-valid JSON with `score: 0, findings: []`.
3. `verdict()`, `passed()`, `nextStep()`, and `securityOf()` accepted `score: 0` with `findings: []` as a passing round and stamped `security clear` (producing 48 false-pass rounds across 37 PRs on 2026-12-12; `#1318` was closed unmerged so no `unread` schema field exists on `main`).
4. On `moq-dev/kodecs#225`, a lone `--harness claude` retry without the peer seat's local state posted a newer `quest review` `success` status that superseded an open Codex finding and dropped `security-pass`.

Implementation (`packages/cli/src/review.ts`, `packages/cli/src/review-record.ts`, `test/review*.test.ts`):
1. **Fail Turn 1 immediately on API/auth/policy/empty failures:**
   - In `claude.reader()` (and sibling readers), fail immediately when `api_error_status` is set (even if `is_error !== true` and exit code is `0`), when `result.result` reports an API/auth/content-policy refusal or slash-command error, or when `/code-review` produces no review output/coverage.
   - Classify provider policy refusal (`403`), auth failure, and malformed output separately, and fail closed without saving round state or failing over a policy refusal to another provider (preserving the unreviewed range intact for retry).
2. **Explicit verdict completion contract (`FINDINGS` schema, `reportPrompt`, `verdict()`, `passed()`, `securityOf()`):**
   - Add a required `reviewed: boolean` field (and optional unread reason) to the verdict schema and instruct `reportPrompt` to emit `reviewed: false` whenever the review did not actually read the head.
   - Reject `reviewed === false`, and reject `score === 0` with `findings.length === 0`, as an incomplete/unreviewed seat failure—saving no round, advancing neither `nextStep()` nor `passed()`, and never marking `security clear` without every required seat completing a verified review of the head.
3. **Single-harness multi-seat attestation guard:**
   - Block a single-harness (`--harness`) run on a multi-seat review level from posting a passing `quest review` commit status or `security clear` unless every required seat for that level holds a complete passing round on that head, so a lone seat retry cannot mask an open peer finding or strip `security-pass`.
4. **Verification (`test/review*.test.ts`):**
   - Turn 1 returning exit `0` with `api_error_status: 403` / content-policy text fails immediately before Turn 2, saves no round, posts no passing or `security clear` status, and does not fail over to another provider.
   - Turn 2 returning `reviewed: false` or `score: 0, findings: []` fails closed with no saved round and no `security clear`.
   - A genuine zero-score review (`reviewed: true` with real open findings) still saves and fails the round normally.
   - A single-harness `--harness claude` run on a 2-seat level PR cannot post a passing or `security clear` status when the peer seat is missing or has open findings.
   - `just check` and `just test` pass.

## Closes

- [#1921](https://github.com/kixel-ai/quest/issues/1921)

## Related

- [Repair malformed reviewer verdicts with one schema-only follow-up turn](/quest/m1/review-verdict-repair.md) - adjacent `reviewWith()` / `verdict()` validation handling
