# [S] Auto-close superseded PRs in quest-land via Supersedes

## Goal

Eliminate duplicate open PRs left behind by contributor takeovers and parked-draft replacements by letting a writer's landing PR declare `Supersedes: #N` (or full same-repo PR URL, with an optional `(head <40-char sha>)` guard for `quest-park/*`) so `quest-land` automatically comments and closes each superseded PR as best-effort post-settlement cleanup across both the own queue and GitHub's native merge queue, and deletes a superseded `quest/*` claim branch when a same-repo `quest-park/*` PR lands.

Non-goals: closing PRs in other repositories, honoring `Supersedes:` on PRs from authors without base write access, closing superseded PRs before the replacement lands on the default branch, or changing contributor takeover security-pass rules.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after an org-wide PR audit found 16 duplicate `takeover/*` PRs leaving originals open alongside them): ✅ add `Supersedes: #N` parsing and automatic post-land close/comment in `packages/land`, deleting the manual-close confirmation rule for takeovers (rejected: continuing to require manual maintainer confirmation before closing superseded originals).

Implementation:

- **Parse `Supersedes:` links in core (`packages/core/src/`)**:
  - Add a pure parser (parallel to issue-closing parsing in `packages/core/src/issues.ts`) extracting same-repo entries `{ number: number; head: string | null }` from `Supersedes: #N`, `Supersedes: #N (head <40-char sha>)`, and `Supersedes: https://github.com/<owner>/<repo>/pull/<N>` lines in a PR body (ignoring cross-repo URLs, self-references, and fenced code blocks; deduplicating by PR number and rejecting conflicting head SHAs for the same PR number).
- **Best-effort post-settlement cleanup (`packages/land/src/land-queue.ts`, `packages/land/src/land-watch.ts`)**:
  - Carry `supersedes` on `Member` alongside `closes` (`packages/land/src/land-queue.ts:676-690`), honoring `Supersedes:` **only** when the landing PR's author has base write access (never on untrusted contributor PRs).
  - Run superseded cleanup **after** the landed member is already recorded as settled in queue state (never inside the throwing path of `settleMember()` at `packages/land/src/land-queue.ts:1137-1165`), so a bad number (e.g. an issue 404 on `/pulls/<n>`), permission error, or API failure is logged and skipped without stalling the merge queue.
  - Also run the same post-land helper from `packages/land/src/land-watch.ts` when the watcher observes a tracked writer PR merged onto the default branch through GitHub's native merge queue (`merge_queue` ruleset, `docs/merge-queue.md:11-12`), deduplicating via the bot's idempotent comment check.
  - **Closing and `quest-park/*` branch deletion safety**:
    - For each entry, fetch `/repos/{owner}/{repo}/pulls/{number}` (skipping on 404/non-PR).
    - If `entry.head !== null` (required for `quest-park/*` branch cleanup) and the superseded PR's current head SHA no longer equals `entry.head`, do **not** close the PR or delete its branch — post an idempotent bot comment explaining that new commits arrived after parking so the draft and claim branch were preserved.
    - Otherwise, if the superseded PR is still open, idempotently post a bot comment naming the landed replacement PR and commit URL (preserving contributor credit) and close it via `PATCH /repos/{owner}/{repo}/pulls/{number}`.
    - When the landed replacement PR's head branch lives in the **base repository itself** (`head.repo.full_name === repo`, matching the sync-branch guard in `docs/merge-queue.md:262`), starts with `quest-park/`, and `entry.head !== null`: delete the superseded PR's same-repo `quest/*` branch whether that PR was just closed **or already closed unmerged** (e.g. closed manually or across a watcher restart), verifying the remote ref tip still equals `entry.head` before deletion.
- **Docs & skills (`packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/run.md`, `docs/pull-requests.md`)**:
  - Update the `Contributors` takeover instructions in `packages/cli/assets/AGENTS.md` to add `Supersedes: #<original>` to takeover replacement PRs and drop the rule leaving originals open for manual close confirmation; update `run.md` (`contributor_pick`) accordingly.
- **Tests**:
  - Add unit tests in `packages/core/test/` for `Supersedes:` parsing (bare `#N`, `#N (head <sha>)`, full URL, multiple entries, code-block ignoring, cross-repo/self rejection).
  - Add unit/integration tests in `packages/land/test/` covering own-queue and native-merge-queue post-settlement cleanup: idempotent comment + close, non-blocking skip on 404/issue number, ignoring `Supersedes:` from non-write authors, rejecting fork `quest-park/*` heads, preserving draft + branch when head moved past recorded parked SHA, and deleting the `quest/*` branch when the draft is already closed unmerged at the parked SHA.
