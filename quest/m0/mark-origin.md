# [M] Read a review post's number only while it names a pull request

## Goal

A writer's review post naming a number no pull request has, such as an issue's, never stops a repository's pull request reads: the 404 on that number clears its mark, while a number a GitHub webhook marked still retries a 404 as a replica catching up.
The rule holds through every race between a post, its mark, a hide of a blocked writer, a replay, and a posts rebuild, with the Worker and the Repository object deployed at different versions.

## Plan

Found by re-reviewing the earlier change under the `v0.30.0` review ladder; still present on `main` at `20fdb01`.

- Today `src/review-posts.ts` marks every number a writer's run names with `Repository.changed({ pulls })`, and `#readPull` in `src/repository.ts` throws on a 404, so a run naming an issue's number fails every read of the repository's marks, and every retry fails again.
- Decided 2026-11-29 (maintainer, on the earlier change): ✅ record each queued mark's origin over two deploys and fix it here (rejected: inferring the origin from the review records and noting it on hides, replays, and rebuilds, which #298 tried and reviewers kept finding races in; accepting those races).
- Agent's recommendation:
  - Deploy 1 (expand): the Repository object accepts an optional origin on `changed`, such as `{ pulls, posted: true }`, and keeps posted numbers apart from webhook-marked ones in its stored marks, merging them so a webhook mark of the same number wins. It skips a 404 only on a number that only a post marked and no `pulls` row holds. A mark stored with no origin, as every mark before deploy 2 is, clears on a 404 only once GitHub's issues endpoint answers that the number is an ordinary issue (no `pull_request` field), and retries otherwise, so an issue's number a post named before the deploy stops no reads after it.
  - Deploy 2: `src/review-posts.ts` sends the origin, once `scripts/skew.ts` accepts it because the deployed object takes the field.
  - Hides, replays and rebuilds need no hand-off, since the origin travels on the mark, not the review record.
- Tests: a post naming an issue's number leaves no mark after its read; a webhook mark of a number a replica 404s keeps its mark; both marks of one number keep the retry; a mark stored without an origin clears when the number is an issue and retries when the issues read is inconclusive.
