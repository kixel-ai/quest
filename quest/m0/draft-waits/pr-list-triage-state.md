# [M] Include PR triage state in quest pr list

## Goal

`quest pr list --json` returns each open PR's triage metadata (`draft`, `base`, `headRef`, `headSha`, `author`, `updatedAt`, `mergeable`, `handedBack`, `hold`, `holdTakenAt`, `autoMerge`, `inMergeQueue`, and advisory `reviewStatus`) alongside `number`, `url`, and `files` in its single paginated GraphQL sweep, so `/quest-run` inspects 100+ open PRs in one call without per-PR `quest status` loops or `gh pr list` fallbacks.

Non-goals: replacing `quest status <pr>`'s full per-PR detail or review-trust validation (writer access, `diff-identical`, `RISK.md` blob check, threads, signals, check logs), or adding a second full-PR GraphQL command.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`):

- **Surface.** ✅ Extend `quest pr list --json` directly rather than adding a separate `quest status --all` command, keeping one paginated GraphQL sweep over open PRs (rejected: a separate `quest status --all` command).

Implementation notes:

- Extend `PullFiles` and its `pullFiles` shape in `packages/core/src/core/forge.ts`, the GraphQL query in `packages/core/src/github/files.ts`, and any shared `forge.files` / fake-GitHub fixtures across `packages/cli`, `packages/web`, and `test/`.
- Fetch in the existing `OpenFiles` GraphQL query (`pullRequests(states: OPEN, first: 50)`): `isDraft`, `baseRefName`, `headRefName`, `headRefOid`, `author { login }`, `updatedAt`, `mergeable`, `body` (to compute `handedBack` via `handedBack(body)` without emitting PR bodies in JSON), `labels` (for `hold: "quest:active" | null`), the latest `LabeledEvent` `createdAt` for `quest:active` (`holdTakenAt: string | null`, reporting `null` if unavailable so stale holds are never masked by later comment/edit `updatedAt` bumps; implicit starter holds still use `updatedAt`), `autoMergeRequest`, native `mergeQueueEntry` (`inMergeQueue: boolean`), and the head commit's raw `quest review` status context (`reviewStatus`, explicitly documented as advisory/untrusted). Keep `files` pagination identical (REST fallback past 100 files, failing loud at 3,000).
- Preserve plain `quest pr list` (`file <url> <path>`) output so existing `grep` workflows stay unchanged, and keep `--help` and `README.md` aligned.
- Update `assets/skills/run.md` to use `quest pr list --json` for discovering ready PRs, un-waited drafts, stale holds, native merge-queue membership (skipping repeat picks for queued PRs), and conflicts, while always running `quest status <pr>` (which enforces `review-trust.ts` writer-access, `diff-identical`, and `RISK.md` checks) before offering a merge pick or dispatching a re-review.
- Verify with unit tests in `test/pull-files.test.ts` covering ready PRs, handed-back drafts, un-waited drafts, explicit `quest:active` hold with `holdTakenAt` (including missing timeline event -> `null`), merge conflicts, `autoMerge`, native `inMergeQueue`, and advisory `reviewStatus`.
