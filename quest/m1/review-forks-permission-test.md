# [XS] Fast HTTP 403 refusal in review-forks permission test

## Goal

Make `test/review-forks.test.ts`'s `"a review refuses before any reviewer runs when the author's permission cannot be read"` test (and any sibling `test/review-*.test.ts` fake-GitHub test hitting the same retry loop) answer with a fast HTTP 403 refusal instead of triggering `GitHubClient`'s 15-second transient-error backoff, so targeted `bun test` passes under Bun's default 5-second timeout and every suite run saves 15 seconds of wall time.

Non-goals: changing `GitHubClient` production retry backoff or raising Bun's test timeouts.

## Plan

Culprit PR: [kixel-ai/quest#1036](https://github.com/kixel-ai/quest/pull/1036) (`test/review-forks.test.ts:1183` relied on `onGitHub` having no handler for `/collaborators/member/permission`, hitting `throw new Error("unexpected GET ...")` in `test/review-shared.ts:200`, which `GitHubClient.request` treats as a transient network error and retries 4 times with real `1 + 2 + 4 + 8 = 15s` backoff).

Decided 2026-12-06 (maintainer, `/quest-import`):

- **Goal:** ✅ Return HTTP 403 in the fake instead of throwing into 15-second retry backoff, and audit sibling `test/review-*.test.ts` fakes for the same trap (rejected: drop).

Implementation guidance:

- `canPush` in `packages/core/src/github/signals.ts` requests `/repos/<owner>/<repo>/collaborators/<login>/permission` with `{ allow: [404] }`, so a `403` JSON response fails immediately with zero retries and exercises the real unreadable-permission path.
- Update the test (or `onGitHub` in `test/review-shared.ts`) so `/collaborators/member/permission` returns HTTP 403 instead of throwing an unhandled network error, and check other `test/review-*.test.ts` tests for any intentional failure relying on `onGitHub`'s `throw new Error("unexpected ...")` fallback.
- Verify `bun test test/review-forks.test.ts -t "author's permission cannot be read"` completes well under 1 second without `--timeout`.

## Closes

- [#1449](https://github.com/kixel-ai/quest/issues/1449)
