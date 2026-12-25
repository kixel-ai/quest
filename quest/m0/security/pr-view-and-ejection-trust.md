# [S] Escape quest pr view output and verify author trust on quest-land ejection comments

## Goal

Harden `quest pr view` (`viewLines`), `quest pr list` (`pullFileLines`), and `ejection()` in `packages/github/src/status.ts` so PR titles, paths, and comments carry non-ambiguous framing, length bounds, and verified author write-access labels, and only verified writers or the configured `quest-land` App are trusted for `<!-- quest land: ... -->` ejection markers — without adding N+1 GitHub API calls on ordinary PRs.

Non-goals: changing the `quest status` output schema beyond accurate `landing-stopped` attribution or rewriting PR discussion fetchers.

## Plan

Culprits: [#2395](https://github.com/kixel-ai/quest/pull/2395) (`viewLines` / `pullFileLines` in `packages/cli/src/pr/status.ts` emitting raw unescaped titles, paths, and comments behind plain `--` lines) and [#2274](https://github.com/kixel-ai/quest/pull/2274) (`ejection()` in `packages/github/src/status.ts` trusting any `author.__typename === "Bot"` or `MEMBER`/`COLLABORATOR` without verifying write permission).

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ harden `viewLines` / `pullFileLines` framing, escaping, size bounds, and verified author-access labeling, and verify write access / land-App identity on ejection comments, keeping API usage flat via regex-first short-circuiting and deduplicated cached lookups.

Performance constraint:
- In `ejection()`, run the cheap `EJECTED.exec(node.body)` regex **first** (matches almost no ordinary comments) and perform permission/app verification only on comments matching the ejection marker.
- In `quest pr view`, resolve author write access once per unique non-`OWNER` commenter in parallel, reusing the reader's ETag/in-memory permission cache (zero N+1 serial REST calls).

Implementation:

- **Escape, bound & label `quest pr view` and `pullFileLines` (`packages/cli/src/pr/status.ts`, `packages/github/src/view.ts`)**:
  - Indent or escape every body line in `viewLines()` so comment bodies cannot collide with `--` record delimiters or header lines (`comment ...`, `review ...`, `thread ...`).
  - Escape line breaks (`\r`, `\n`) in `view.title` and `pullFileLines` paths (`file <url> <path>`).
  - Cap individual non-writer comment/body output length with an explicit truncation marker to bound context size.
  - Tag every author line in `viewLines()` with verified repository access (`write` vs `non-writer`, resolved via `canPush` / `OWNER` shortcut) and mark non-writer posts explicitly as untrusted data.
- **Verify ejection comment authors (`packages/github/src/status.ts`)**:
  - In `ejection()` / `landingStopped`, match `EJECTED.exec(body)` first; then trust human commenters only when `canPush()` confirms write/maintain/admin access (not bare `MEMBER`/`COLLABORATOR`, which can be read-only), and trust bot commenters only when they match the configured/known `quest-land` App identity (or have verified write permission on the repository) rather than any `author.__typename === "Bot"`.
- **Tests (`packages/cli/test/`, `packages/github/test/`)**:
  - Add unit tests confirming embedded `--` / header-like lines inside comment bodies stay framed in `viewLines()`, newline-bearing titles/paths are escaped, non-writer comments carry `non-writer` labels and truncation caps, and arbitrary `Bot` or read-only `MEMBER`/`COLLABORATOR` ejection comments are ignored while verified writers and the land App are honored.
