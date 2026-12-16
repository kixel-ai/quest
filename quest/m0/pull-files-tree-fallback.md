# [M] Recover exact changed paths via Git tree diff when a PR exceeds GitHub's 3,000-file cap

## Goal

Recover the exact changed paths for open PRs that hit GitHub's 3,000-file REST `pulls/:number/files` cap inside `packages/core/src/github/files.ts` by resolving each capped PR's merge base and diffing its merge-base and head Git trees (with bounded traversal, explicit completeness checks, and head/base snapshot revalidation), while continuing to fail closed if exact enumeration cannot complete.

Non-goals: adding a per-PR incomplete status to `PullFiles` or allowing partial file lists to pass overlap checks; checking out or executing PR code; or changing `/forge/files` (already removed from the CLI in [#2113](https://github.com/kixel-ai/quest/pull/2113), where `quest pr list` reads GitHub directly through `packages/core/src/github/files.ts`).

## Plan

Decided 2026-12-16 (maintainer, `/quest-import` of [#2102](https://github.com/kixel-ai/quest/issues/2102)): ✅ recover exact changed paths via Git tree-diff fallback in `packages/core/src/github/files.ts`, failing closed if exact enumeration cannot complete (rejected: adding per-PR incomplete status to `PullFiles`, or closing).

Problem verified in `packages/core/src/github/files.ts`: `openFiles()` falls back from GraphQL's 100-file page to REST `GET /repos/:owner/:repo/pulls/:number/files?per_page=100`, marks `cut = rest.length >= 3000`, and `openPullFiles()` rejects the entire listing when any single open PR hits the cap (blocking `quest pr list`, overlap checks, and triage across the whole repository whenever one large PR like `kixel-ai/rind#1994` with 3,564 files is open).

Implementation guidance:

- **Capture exact base & head snapshot in `OPEN` (`packages/core/src/github/files.ts`):**
  - Include `baseRefOid` alongside `headRefOid` in the `OPEN` GraphQL query so every PR snapshot has both commit SHAs before pagination or fallback starts.
  - Keep `packages/core/src/github/` free of Node/local-git APIs (`GitHubReader` uses `fetch` only).
- **Build exact merge-base + Git tree-diff fallback on `packages/core/src/github/history.ts`:**
  - Trigger fallback whenever REST pagination hits `REST_LIMIT` (`rest.length >= 3000`, including an exact 3,000-file PR since REST cannot distinguish 3,000 from 3,001+). Resolve and revalidate each PR's complete path list before appending it so `files.ts` can drop the intermediate `cut` flag and final scan.
  - Reuse `history(github, repository)` in `packages/core/src/github/history.ts`, which already resolves immutable commit trees (`commit(sha)`), rejects truncated trees and unknown entry types (`tree(oid)`), verifies unique merge bases (`mergeBase(baseRefOid, headRefOid)` via `/compare/:from...:to?per_page=1`, never a two-dot diff against a moving base tip), and honors `github.localHistory` when present. Handle `mergeBase === head` cleanly (0 changed paths), and fail closed if `mergeBase` returns `null` (criss-cross / unrelated history).
  - Diff the merge-base tree and head tree top-down by tree OID, skipping unchanged subtrees immediately whenever both sides share the same tree `oid` and `mode`. For purely added or deleted subtrees, add a bounded `?recursive=1` subtree read helper where it reduces requests (1 call when `truncated: false`) and fall back to child-subtree `tree(oid)` traversal if `truncated: true`.
  - Enforce explicit traversal bounds (maximum tree requests, depth, and path count) and explicit completeness checks: if any tree response is `truncated: true` and cannot be fully expanded via non-truncated child trees, or if compare/tree fetches fail or exceed bounds, fail closed with an error rather than returning partial paths.
  - Preserve exact path semantics: handle adds, deletes, content modifications, mode-only changes, file↔directory type replacements, submodules (`160000`), and unusual filenames verbatim. Because Git tree diff has no rename heuristic, a rename in a capped PR emits both its removed old path and added new path (strictly safer for overlap checks, while uncapped REST PRs keep their existing `filename`-only behavior); update `PullFiles.files`'s JSDoc in `packages/core/src/core/forge.ts` to document that capped tree-diff fallback lists both paths on renames.
- **Snapshot revalidation (anti-TOCTOU):**
  - After REST pagination (`hasNextPage`) or tree-diff fallback finishes for a PR, revalidate that the PR's live `headRefOid` and `baseRefOid` still match the snapshot being read (via a targeted PR read). On mid-read drift (force-push or base retarget), retry bounded times against the updated snapshot or fail closed so paths from another revision are never attached to an older `headSha`.
- **Tests (`test/pull-files.test.ts`):**
  - Small sibling PR alongside a 3,001-file PR: returns both PRs sorted by number, including the 3,001st changed path.
  - Exactly-at-cap PR (3,000 files): triggers fallback and returns exact paths.
  - Unchanged subtree pruning, added/deleted subtrees with `truncated: false` and `truncated: true` fallback to child trees, adds/deletes/modifications/mode changes/file↔directory swaps/submodules/renames/unusual filenames.
  - Mid-read `headRefOid`/`baseRefOid` change during REST pagination or tree fallback (retries cleanly or fails closed without mismatching `headSha`).
  - Genuinely incomplete enumeration (non-unique/missing merge base, unexpandable truncated leaf tree, failed compare, or bound exceeded) fails closed.

## Closes

- [#2102](https://github.com/kixel-ai/quest/issues/2102)
