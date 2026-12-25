# [S] Handle unknown auto-merge heads in quest next and invalidate signal caches on check arrivals

## Goal

Stop `quest next` from silently treating blocked PRs as `queued` when `autoMerge.head` is unknown or snapshots race, resolve required bot reviewers from base branch rulesets even before their check runs start, and invalidate `land-watch`'s 15-minute signal cache when check runs or statuses arrive.

Non-goals: unifying `next`, `hold`, `idle`, and `land` into `evaluatePr` (owned by [pr-policy-evaluator.md](/quest/m1/cli-redesign/pr-policy-evaluator.md)) or changing `quest-land`'s merge-queue execution order.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after Dark Matter accounting audit): ✅ when `status.autoMerge.head === null` (during GitHub `/activity` lag or same-second push+arm), wait as `queued` only when the PR has no actionable blockers, and fall through to iterate/ask when blockers exist (rejected: never treating `autoMerge.head === null` as `armed`, which causes noisy prompts during normal 14s–6m `/activity` lag on clean PRs).

- **Guard unknown `autoMerge.head` and mixed snapshots in `quest next` (`packages/cli/src/pr/next/classify.ts`, `packages/cli/src/pr/next/gather.ts`)**:
  - In `classify.ts` (and `packages/core/src/pr-policy.ts` if [PR #2624](https://github.com/kixel-ai/quest/pull/2624) lands first), keep the existing `conflicting` and failing-required-check exclusions on `armed` for **every** auto-merge head (both verified and unknown), and when `status.autoMerge.head === null` additionally require that the PR has no actionable blockers (`signals`, `open_findings`, `changes_requested`, unresolved required `threads`, or `afkUnsure`) before short-circuiting to `wait (queued)`. When blockers exist with `status.autoMerge.head === null`, fall through to `dispatch_iterate` / `ask_human` (noting that stale auto-merge must be disarmed) so same-second push+arm or `/activity` outages never hide blocked PRs behind `queued`.
  - In `gather.ts` / `classify.ts`, verify `pull.sha === status.head` (or carry `body` from `pullRequestStatuses`'s own GraphQL read) so concurrent `openPullFiles` and `openPullRequests` calls never mix a PR body from an older snapshot with a newer head's status.
- **Resolve required bot reviewers from base rulesets and invalidate `land-watch` signal cache (`packages/github/src/signals.ts`, `packages/land/src/land-watch.ts`)**:
  - In `signals.ts`, augment `readRequiredPosters` with required check app IDs / workflows from the base branch's `requirements()` rulesets so a required bot reviewer's finding posted before its check run is created on `head` is not silently discarded as optional.
  - In `land-watch.ts` (`readCachedSignals`), include the head's check-run/status digest in the cache key (or skip caching `signals: []` while any required check is still pending or unreported) so check-run arrivals — which do not bump `pull.updatedAt` — invalidate the 15-minute `SIGNAL_CACHE_TTL` cache immediately.
- **Verification**: add unit tests in `packages/cli/test/next.test.ts`, `packages/github/test/signals.test.ts`, and `packages/land/test/land-watch.test.ts` covering `autoMerge.head === null` (clean -> `wait queued`; blocked by signal/`changes_requested`/open findings -> `dispatch_iterate`), mismatched `pull.sha` vs `status.head`, bot review posted prior to required check run start, and `readCachedSignals` invalidation on check arrival; run `just check` and `just test`.

## Related

- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - consolidates `classify.ts` policy into `packages/core/src/pr-policy.ts`
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - also modifies `packages/cli/src/pr/next/`
- [Fix GitHub REST pagination ETag truncation, clock-skew drift, stale permission TTLs, and 100-item timeline windows](/quest/m0/reliability/github-cache-clock-and-timeline-truth.md) - sibling forge/queue-truth quest
