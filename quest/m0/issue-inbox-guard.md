# [S] Refuse new quest files on quest branches and delete duplicate scanning

## Goal

Enforce in `quest check --base` (and therefore `quest merge`'s `landingCheck`) that `quest/*` branches cannot add new quest files relative to the merge base, and delete cross-PR duplicate quest scanning (`packages/core/src/github/duplicates.ts` and `Status.duplicates`) to remove dead code and extra GitHub API reads on every `quest status`.

Non-goals: restricting `quest-plan/*`, `quest-import/*`, `quest-recurring/*`, or `quest-land/flaky-*` branches; modifying `packages/cli/src/land-watch-flaky.ts` (which stays the one automated quest creator for `quest/m0/flaky/*.md`); or modifying the retiring Cloudflare Worker in `packages/web` (handled by [kixel-ai/quest#1162](https://github.com/kixel-ai/quest/pull/1162)).

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan`, see [Route follow-ups and cross-repo work to GitHub issues](/quest/m0/issue-inbox-rules.md)):

- CLI enforcement and duplicate-scanner cleanup? ✅ Refuse newly added quest files on `quest/*` branches in `quest check --base` (and `quest merge`) and delete `packages/core/src/github/duplicates.ts` (rejected: prose rules only with or without deleting `duplicates.ts`).
- `land-watch-flaky.ts`? ✅ Keep `quest-land/flaky-*` creating `quest/m0/flaky/*.md` for `main` to `stable` promotion gating (rejected: switching flaky skips to GitHub issues).

Changes:

- `packages/cli/src/landed.ts`:
  - In `landed()`, whenever `branch` starts with `quest/`, collect all newly added quest documents (`isQuest(path)`) under `quest/` relative to `forkPoint`: tracked/committed additions via `git diff --no-renames --diff-filter=A --name-only --no-ext-diff -z` plus, in working-tree mode (`options.head === undefined`), untracked quest files via `git ls-files --others --exclude-standard -z -- ${relative}quest/`. Emit a finding for every newly added quest file outside the rollover exception below.
  - Keep allowed on `quest/*` branches: deleting or editing the claimed quest; editing or deleting links in other quests (such as `quest rm` or `quest check --fix`); and a milestone rollover of the claimed quest when `quest/<milestone>/<rest>.md` existed at `forkPoint` and is deleted relative to `forkPoint`, allowing (a) adding the same relative path under another milestone (`quest/<other-milestone>/<rest>.md`) regardless of content similarity (covering both `assets/audit.md`'s `quest rm` + recreate with rewritten `## Plan`/`## Required`/`## Scheduled` and `quest mv`), and (b) when that rollover adds `quest/<other-milestone>/<rest>.md`, also adding `quest/<other-milestone>/README.md` if that milestone `README.md` did not exist at `forkPoint`.
  - Point the error message directly to the fix: address the work in this PR or file a GitHub issue, and add new quests only on `quest-plan/*` or `quest-import/*`.
- Delete `packages/core/src/github/duplicates.ts` and remove `duplicateQuests`, `type Duplicate`, and `Status.duplicates` from `packages/core/src/github/status.ts`, `packages/core/src/core/forge.ts`, `packages/core/src/core/index.ts`, `packages/cli/src/status.ts`, `packages/cli/src/main.ts`, `README.md` (keeping `--help` examples in sync), `test/status.test.ts`, `test/status-fakes.ts` (dead `options.open` duplicate-read stubbing), and `test/fixtures/status-before-868.json`. Update the stale duplicate-search comment in `packages/core/src/github/files.ts` while keeping `openFiles` (still used by `openPullFiles`).
- Mark the PR title with `!` per `RISK.md` because removing `duplicates` from `Status` changes `quest status --json`.

Tests: unit and integration tests cover `quest check --base` and `landingCheck` refusing a newly added `quest/**/*.md` file on a `quest/*` branch (committed, staged, and untracked working-tree files), allowing edits/deletions to the claimed quest, link-cleanup edits in other quests, milestone rollover of the claimed recurring quest with low content similarity (as `assets/audit.md` does via `quest rm` + recreate, and `quest mv`) plus creating a missing next-milestone `README.md` only for that rollover milestone (while still refusing an unrelated new milestone `README.md` or extra quest file), and new quest files on `quest-plan/*`, `quest-import/*`, and `quest-land/flaky-*`; `quest status` tests confirm no open-PR file-list reads run for duplicate scanning and `just check` and `just test` pass.

## Required

- [Route follow-ups and cross-repo work to GitHub issues](/quest/m0/issue-inbox-rules.md) - shipped rules and skills stop instructing agents to add follow-up quests before the CLI refuses them
