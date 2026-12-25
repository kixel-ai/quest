# [M] Carry writer review attestation across generated-only base merges

## Goal

Stop forcing redundant multi-seat re-reviews when a reviewed writer PR merges the base branch and regenerates only files declared under the base's `[land.generated]` paths (observed on 70 reviewed PRs over 30 days downstream in `moq-dev/moq.pro`), while preserving strict fail-closed boundaries for non-generated edits, protected paths, and contributor PRs.

Non-goals: carrying review across edits to non-generated files, allowing a PR's own `quest.toml` to declare or widen `[land.generated]`, carrying review or security passes on contributor PRs, or scoping partial re-reviews to remerge-diff hunks.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` downstream review-cost audit): ✅ extend `baseMergeReaches` (`packages/cli/src/pr/base-merge.ts`, writer PRs only) so a base merge whose diff beyond clean `git merge-tree` (plus `quest resolve` where applicable) lies strictly under the merged base commit's `[land.generated]` paths carries review attestation forward (rejected: carrying only when `quest-land` itself ran regeneration; dropping [#2555](https://github.com/kixel-ai/quest/issues/2555)).

Implementation:

- **Writer-only opt-in across `BaseMergeReaches` (`packages/github/src/client.ts`, `packages/github/src/review-trust.ts`, `packages/github/src/status.ts`)**:
  - Extend `BaseMergeReaches` parameters (`packages/github/src/client.ts:17`) with `allowGenerated?: boolean` (default `false`).
  - Pass `allowGenerated: true` ONLY for writer PRs:
    - In `packages/github/src/status.ts:231`, pass `allowGenerated: status.author?.access === "write"` into `countedReview()`.
    - In `packages/github/src/review-trust.ts` (`unreviewedProtected` / `countedReview`), verify writer access (`pullAuthor(...).writer`, never contributor PRs) before passing `allowGenerated: true`; keep `allowGenerated: false` in `contributorClearance()` (preserving `securityPass()`'s exact `state === "current"` requirement on contributor heads).
- **Generated-only verification in `packages/cli/src/pr/base-merge.ts`**:
  - Read `[land.generated]` strictly from the merged base parent (`theirs`, never `ours` / the PR head) via `parseQuestManifest` (same trust rule as `declaredGenerated()` in `packages/land/src/land-generated.ts`); if `theirs` has no `quest.toml`, no `[land.generated]`, or an invalid manifest, fall back to strict clean-merge checking only.
  - When `allowGenerated` is true and `theirs` declares valid `[land.generated]`:
    - Permit `git merge-tree` conflicts ONLY in files with `merge=quest` (settled identically to `quest resolve`) OR paths matching `isGenerated(generated, path)` (never unlisted/directory-rename conflicts, never submodule mode `160000`, never a `protectedReason` path such as `.github/workflows/`, `.github/actions/`, or `CODEOWNERS`).
    - Compare the clean/resolved merged tree against `sha^{tree}` via `git diff-tree -r -z --no-renames`: accept the merge commit `sha` if and only if every differing path (outside `quest resolve`-settled conflicts) satisfies `isGenerated(generated, path)`, has non-submodule modes (`!== "160000"` on both sides), and is NOT a `protectedReason` path.
  - Keep memoization in `baseMergeReaches` keyed by `(sha, allowGenerated)` so writer and non-writer checks never share a cached result.
- **Tests (`packages/cli/test/base-merge.test.ts`, `packages/github/test/`)**:
  - Cover: clean base merge + regenerated `[land.generated]` files (single merge and multi-merge chain), generated-file conflict resolved cleanly alongside `[land.generated]` regeneration, rejection when any non-generated file changes in the merge commit, rejection when a generated path is a submodule or `protectedReason` path, rejection when `[land.generated]` is added/widened only on the PR branch (`ours`) rather than `base` (`theirs`), and rejection on contributor PRs (`allowGenerated: false`).
- **Verification**: `just check` and `just test`.

## Closes

- [#2555](https://github.com/kixel-ai/quest/issues/2555)

## Related

- [Replay identical-diff base merges across hosts in quest review](/quest/m0/token-efficiency/cli-cross-host-review-replay.md) - complementary cross-host identical-diff replay
