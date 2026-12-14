# [S] Move remaining PR and status reads to GitHub GraphQL

## Goal

Move the remaining read-only PR and commit-status lookups in `quest advise`, `quest review`, and `GitHubForge.pulls` directly to GitHub GraphQL so they do not depend on `KixelQuestForge` or fail when GitHub REST `core` quota is spent.

Non-goals: routing reads through `KixelQuestForge` (being retired in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md)), moving `reviewPull.attest()` (`POST /statuses/{sha}`, which GraphQL cannot write) off REST, or reworking the GraphQL preflight and writes already landed in [#2033](https://github.com/kixel-ai/quest/pull/2033) and [#2034](https://github.com/kixel-ai/quest/pull/2034).

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` for [#2019](https://github.com/kixel-ai/quest/issues/2019)):

- ✅ Reshape to direct GitHub GraphQL reads, dropping `KixelQuestForge` routing (conflicts with [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md)) and the already-landed GraphQL preflight/writes ([#2033](https://github.com/kixel-ai/quest/pull/2033), [#2034](https://github.com/kixel-ai/quest/pull/2034)) (rejected: REST-with-GraphQL fallback; rejected: close as superseded).
- ✅ Keep `reviewPull.attest()` (`POST /statuses/{sha}`) on REST since GraphQL lacks a commit-status write mutation.

Implementation guidance:

- **Remaining REST reads in `packages/cli/src/review-record.ts`**:
  - `reviewPull.body`: read `repository.pullRequest(number).body` via `github.client.graphql(...)` instead of `GET /pulls/{number}`.
  - `pullMerged`: read PR merge/close state, head/base refs, and landing receipt data via GraphQL instead of REST `GET /pulls/{number}`.
  - `selectPull.verify`: verify current PR state, head SHA, base branch, and body via GraphQL while preserving exact-head and body integrity checks.
  - `reviewPull.latest`: move commit-status lookup to GraphQL (`Commit.status.context(name: "quest review")`), verifying how `newest(sha, from)` matches `target_url` when multiple PRs share a head SHA with different merge bases (only keep a narrow REST fallback if GitHub's GraphQL schema cannot return older statuses for a shared head with a mismatched `targetUrl`).
  - `reviewPull.mergeBase`: replace REST `/compare/{base}...{sha}` with GraphQL or local/remote git history where supported, documenting any GitHub GraphQL schema limit if no direct `merge_base_commit` equivalent exists for arbitrary base/head pairs.
- **Remaining REST reads in `packages/core/src/github/claims.ts`**:
  - `openPullRequests` (and `authored`, backing `GitHubForge.pulls` and `held`): move `GET /pulls?state=open&per_page=100` to bounded paginated GraphQL `repository.pullRequests(states: OPEN, first: 100, after: $after)` matching `packages/core/src/github/files.ts`.
  - `landedHeads` (and its `receipts` / `mergedPulls` helpers): move closed PR, issue-comment receipt, and non-default queue App check-run lookups to GraphQL while preserving unedited-comment, bot-identity, and base-reachability checks so queue-landed closed PRs stay distinct from merely closed PRs.
- **Tests**: cover `quest advise`, `quest review`, and `GitHubForge.pulls` with REST `core` unavailable, same-branch-name PRs on different forks, exact head/body verification in `selectPull.verify`, and queue-landed closed PRs versus unmerged closed PRs (`test/claims.test.ts`, `test/review-pr.test.ts`, `test/review-forks.test.ts`, `test/review-record.test.ts`).

## Closes

- [#2019](https://github.com/kixel-ai/quest/issues/2019)

## Related

- [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md) - removes `KixelQuestForge` `/forge` routing
- [Slim quest review status attestation](/quest/m1/slim-quest/slim-review-and-status.md) - simplifies `review-record.ts` commit-status writes and telemetry
