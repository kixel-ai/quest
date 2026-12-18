# [M] File failing push-to-merge-branch landing checks from JSON artifacts in quest-land

## Goal

Add a repo-agnostic push-to-merge-branch landing-check filing path in `quest-land` configured via `quest.toml` that reads an uploaded JSON artifact with a generic per-landing outcome schema, files one `<first-milestone>` quest per failing landing SHA (distinguishing unaccepted regressions from confirmed measurement failures, skipping green/accepted outcomes), and records run ID/attempt/outcome in durable commit evidence so batch counts remain accurate even after quests are deleted.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2220](https://github.com/kixel-ai/quest/issues/2220)):

- ✅ Add a generic `quest.toml`-configured push landing-check watcher in `quest-land` (rejected: hardcoding `moq-dev/moq`/`kuic-landing.yml`/`quest/0`, filing inside `moq-dev/moq`).
- ✅ Read per-landing outcomes from a declared uploaded JSON artifact with a generic schema (rejected: parsing stdout job logs; GitHub REST does not expose `GITHUB_STEP_SUMMARY`).

Implementation notes:

- Extend `[land]` in `packages/core/src/core/manifest.ts` to declare push-to-merge-branch landing-check watchers (workflow filename and artifact name/schema) validated by `parseQuestManifest`.
- Add a dedicated push-to-merge-branch reader alongside `packages/land/src/land-watch-red.ts`'s scheduled red-suite watcher rather than overloading its newest-run-per-workflow filter. Read each completed push run targeting `[repo] merge` (including consecutive failures), download and validate the declared JSON artifact, and keep retryable API/artifact-fetch failures distinct from confirmed measurement failures so transient fetches never advance past a run silently.
- File one quest per failing landing SHA under `<first-milestone>` (resolved via `comparePaths` like `firstMilestone` in `land-watch-red.ts`), distinguishing unaccepted regressions (which deduplicate later batch work even after the quest is deleted) from confirmed measurement failures (which remain eligible for batch counting), and skip green or accepted outcomes.
- Record landing SHA, PR, run ID, run attempt, and outcome in durable filing-commit evidence (and watcher state) so reruns of a SHA and deleted quests stay deduplicated without touching the merge gate.
- `moq-dev/moq#12523` is the first consumer that will align its uploaded JSON artifact to this generic contract.
- Test manifest validation, consecutive failing push runs, rerun of the same SHA, deleted quest deduplication vs measurement-failure eligibility, accepted/green skipping, incomplete/missing artifact vs confirmed measurement failure, and retryable fetch errors in `packages/land/test/`.

## Closes

- [#2220](https://github.com/kixel-ai/quest/issues/2220)

## Related

- [Layer stable-queue refusals and nightly-batch ranges onto red-suites](/quest/m1/red-suites.md) - sibling watcher in `packages/land/src/land-watch-red.ts`
- [moq-dev/moq#12523](https://github.com/moq-dev/moq/pull/12523) - first downstream consumer that will emit the generic landing-check JSON artifact
