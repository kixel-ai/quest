# [M] Include PR triage state in quest pr list

## Goal

`quest pr list --json` returns each open PR's triage metadata (`draft`, `base`, `headRef`, `headSha`, `author`, `updatedAt`, `mergeable`, `handedBack`, `hold`, `autoMerge`, and `reviewStatus`) alongside `number`, `url`, and `files` in its single paginated GraphQL sweep, so `/quest-run` inspects 100+ open PRs in one call without per-PR `quest status` loops or `gh pr list` fallbacks.

Non-goals: replacing `quest status <pr>`'s full per-PR detail (review threads, signals, check logs), or adding a second full-PR GraphQL command.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`):

- **Surface.** ✅ Extend `quest pr list --json` directly rather than adding a separate `quest status --all` command, keeping one paginated GraphQL sweep over open PRs (rejected: a separate `quest status --all` command).

Implementation notes:

- Extend `PullFiles` and its `pullFiles` shape in `packages/core/src/core/forge.ts`, the GraphQL query in `packages/core/src/github/files.ts`, and any shared `forge.files` / fake-GitHub fixtures across `packages/cli`, `packages/web`, and `test/`.
- Fetch in the existing `OpenFiles` GraphQL query (`pullRequests(states: OPEN, first: 50)`): `isDraft`, `baseRefName`, `headRefName`, `headRefOid`, `author { login }`, `updatedAt`, `mergeable`, `body` (to compute `handedBack` via `handedBack(body)` without shipping full PR bodies in JSON), `labels` (to extract any `quest:active` hold label), `autoMergeRequest`, and the head commit's `quest review` status context (`reviewStatus`). Keep `files` pagination identical (REST fallback past 100 files, failing loud at 3,000).
- Preserve plain `quest pr list` (`file <url> <path>`) output so existing `grep` workflows stay unchanged, and keep `--help` and `README.md` aligned.
- Update `assets/skills/run.md` to use `quest pr list --json` directly for ready PRs, un-waited drafts, stale holds, and conflict checks (running `quest status <pr>` only on PRs needing detailed signals/threads/checks).
- Verify with unit tests in `test/pull-files.test.ts` covering ready PRs, handed-back drafts, un-waited drafts, `quest:active` holds, merge conflicts, auto-merge, and `quest review` status states.
