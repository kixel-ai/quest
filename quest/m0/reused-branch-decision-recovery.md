# [S] Resolve inherited decision statuses through their recording PR

## Goal

Review resolves an inherited decision status through the PR that recorded it, treating verified merged-PR choices as settled while still stopping when unverifiable.

Non-goals: changing how `flaggedDecisions` walks force-pushed former heads of the current PR, or weakening the missing-upload stop when a status's recording PR cannot be verified as merged.

## Plan

Decided 2026-12-21 (maintainer, `/quest-import`): ✅ resolve inherited decision status through the recording PR and treat choices from a verified merged PR as settled, while still stopping when unverifiable (rejected: resurfacing inherited choices on the new PR; closing as edge case).

Regression from [#2158](https://github.com/kixel-ai/quest/pull/2158) (`53a9b262c33`), observed when `kixel-ai/rind#2288` and `kixel-ai/rind#2324` merged from the same reused branch: `flaggedDecisions` (`packages/github/src/review-trust.ts:154-191`) collects a `quest review` `, decisions` status on an inherited commit whose merge base with the base branch still matches after squash merge, and `recoverDecisions` (`packages/cli/src/review-record.ts:729-818`) queries `/ingest/review-decisions` scoped only to the current PR number (`packages/cli/src/review-record.ts:758`, `packages/server/src/ingest.ts:286-295`), causing the inherited status to fail as a missing upload.

- **Server (`packages/server/src/ingest.ts:251-305`, `REVIEW_DECISIONS`):** Include the recording PR `number` in each returned row, and accept an optional bounded `statuses` query parameter (status node IDs) so the endpoint can also look up `verified_review_runs FINAL` rows by `(repository_id, review_status IN (...))` across PRs in the same repository while keeping writer push-access authorization and rejecting malformed or oversized lists. No ClickHouse migration is needed because `verified_review_runs` already stores `repository_id`, `number`, `review_status`, and `head`. Deploy the server change before or alongside the CLI; against an older server that ignores `statuses`, the CLI fails closed as today.
- **CLI and GitHub verification (`packages/cli/src/review-record.ts:729-818`, `packages/github/src/review-trust.ts:154-191`):** Pass unresolved held status IDs to `/ingest/review-decisions`. When a held `(status, head)` matches a row recorded on another PR `otherNumber !== pull.number` with matching `head`, verify via the existing landed-PR check (`landedHeads` in `packages/github/src/claims.ts:273-308` / `pullMerged` in `packages/cli/src/review-record.ts:632`) that PR `otherNumber` in the same repository landed (covering both GitHub-merged PRs and queue-landed closed PRs with a verified landing receipt).
  - **Verified landed recording PR:** Treat its inherited choices as settled — remove `status` from `holds` without resurfacing those decisions onto the new PR, and without setting `incompleteDecisions = []` or attesting `, decisions` when no other holds or current-PR decisions remain. Likewise, if an earlier review on the current PR failed lookup and attested a propagation-only `, decisions` status with `decisions: []`, that empty current-PR status stops holding once every inherited status it propagated is settled, so a previously stuck PR clears on its next review.
  - **Open or closed-unlanded recording PR:** Do not treat as settled; recover its decisions onto the current PR (or keep the hold if historical/unrecorded) as with a current-PR hold.
  - **Unverifiable (no matching server row, head mismatch, or GitHub cannot verify landed state):** Fail closed and keep the status in `holds` so `incompleteDecisions` still blocks publishing a plain pass.
- **Verification:** Add server tests in `packages/server/test/ingest.test.ts` (cross-PR status lookup, recording `number` in response, bounded/validated `statuses` param, writer auth) and CLI/trust tests in `test/review-retry.test.ts` and `test/status.test.ts` covering: a reused branch carrying a verified merged or queue-landed PR's decision status (clears without resurfacing decisions or attesting `, decisions`); a failed lookup that attested an empty current-PR `, decisions` status followed by a successful lookup (clears on retry); closed-unlanded and open recording PRs (still held/recovered); and missing server row, head mismatch, or GitHub lookup failure (fails closed as `incompleteDecisions`).

## Closes

- [#2294](https://github.com/kixel-ai/quest/issues/2294)
