# [S] Require a success conclusion for merge-queue candidate checks

## Goal

Require a `SUCCESS` check-run conclusion (treating `SKIPPED` and `NEUTRAL` as failing, not passing) for required checks evaluated on merge-queue candidate commits in `quest land` (`packages/cli/src/land.ts` `requiredChecks` and `packages/cli/src/land-queue.ts`), so a PR that alters a candidate workflow's `if:` condition to skip a required check cannot advance the base branch.

Non-goals: modifying the retiring legacy Cloudflare Worker (`packages/web/src/queue.ts`, retired in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md)), rejecting `SKIPPED` checks on pull request heads (such as `.github/workflows/queue-pr.yml`), or changing `quest wait` / `quest status` check classification outside candidate landing.

## Plan

Reshaped from [#1821](https://github.com/kixel-ai/quest/issues/1821): the issue cited retiring `packages/web/src/queue.ts:1643-1650`, but the live self-hosted merge queue (`packages/cli/src/land-queue.ts:910` -> `packages/cli/src/land.ts:489-558` `requiredChecks`) shares the exact same permissiveness through `classifyCheck()` -> `contextOutcome()` in `packages/core/src/github/checks.ts:9` (`PASSING = ["SUCCESS", "NEUTRAL", "SKIPPED"]`).

Implementation notes (`packages/cli/src/land.ts`, `packages/cli/src/land-queue.ts`, `packages/core/src/github/checks.ts`, `test/land.test.ts`, `test/land-queue.test.ts`):

1. **Strict `SUCCESS` evaluation for candidate required checks:**
   - In `packages/cli/src/land.ts` (`requiredChecks`, called by `packages/cli/src/land-queue.ts:910`), evaluate required candidate check runs strictly: only `conclusion === "SUCCESS"` passes, while `SKIPPED` and `NEUTRAL` count as `failing`.
   - Preserve exact-SHA, expected-App pinning (`need.app`), latest-rerun matching (`latestContexts` / `currentChecks`), and commit-status `SUCCESS` handling, and keep optional checks outside the gate.
   - Keep PR-head check evaluation (`land.ts:427`), `quest merge --land` (`hold.ts`), `quest wait`, and `quest status` accepting `SKIPPED` check runs so PR-only placeholders such as `.github/workflows/queue-pr.yml` continue to pass on pull request heads.
2. **Audit candidate workflows:**
   - Check managed repositories' merge-queue candidate workflows (including docs-only paths) to confirm no legitimate required candidate check intentionally concludes `skipped` or `neutral` instead of emitting `success`.
3. **Verification:**
   - Add synthetic check-run tests covering: a required candidate check concluding `SKIPPED` or `NEUTRAL` fails and leaves the base branch unchanged; an older `SUCCESS` followed by a `SKIPPED` rerun fails; a required candidate check concluding `SUCCESS` from the expected app passes; and a `SKIPPED` check on a pull request head continues to pass.

## Closes

- [#1821](https://github.com/kixel-ai/quest/issues/1821)
