# [S] Reusable release-plz scheduled publish workflow on stable

## Goal

Ship Quest's reusable GitHub Actions scheduled-publish workflow for Rust/Cargo libraries (`moq`, `rind`, `rust2`, `crabx`) on `stable`, running stock upstream `release-plz` with warm shared `mbx` and zero Release PRs once the `kixel-ai/rind` spike validates all four paths end-to-end.

Non-goals: cutting over `kixel-ai/quest` itself (owned by `/quest/m0/ci/quest-stable-release-cutover.md`), per-repository rollout across downstream libraries, or retiring `moq-dev/moq`'s `version.json` `phase` lock before `rind` spike findings settle it.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan` of scheduled releases; amended 2026-12-23 to daily cadence, amended 2026-12-27 back onto GitHub Actions): ✅ libraries auto-publish every bump (breaking bumps included) once a day plus on `workflow_dispatch` by pushing `release-plz update`'s bump commit directly to `stable` through the release App's bypass, with no Release PR and no bump-only classifier, because merging the Promotion PR (with its required version preview) already chose any breaking release.

Amended 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ split this reusable `release-plz` publish workflow into its own quest so it is the only piece gated on [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md), unblocking shared `stable` queue/promotion plumbing and `kixel-ai/quest`'s own cutover in parallel.

- **Reusable scheduled-publish workflow (`.github/workflows/`):**
  - Daily dispatcher on `main` plus reusable publish workflow dispatched on `stable`, serialized one run at a time per repository, scoping the release App token strictly to the bump-push and publish steps (waiting for the dispatched run's conclusion so scheduled reporting sees failures).
  - Finish any unpublished version already on `stable` first, publishing from the bump commit that set it rather than `stable`'s tip so a previous run whose bump push landed but whose publish failed completes before any new bump.
  - Run `release-plz update` with full dependency updates off plus the repository's optional post-bump step (such as `just rs cargo-nix`), refuse any commit touching files outside versions, workspace lockfile entries, `CHANGELOG.md`, and declared post-bump output (since it bypasses `release-gate`), push only that commit via the release App bypass, and run `release-plz release` (carrying migration notes from the merged Promotion PR body on breaking bumps).
  - If the push is rejected because `stable` moved concurrently, publish nothing and let the next run retry; after a successful publish, refresh the open Promotion PR's version preview.
- **Verification:**
  - Add workflow/script tests covering: no-op when `stable` has nothing new/unpublished; clean abort on concurrent push rejection; recovering an unpublished version from its earlier bump commit even after `stable` advanced; and refusing a bump commit that alters unexpected files.
  - Incorporate measured timings and edge cases recorded by the `rind` spike, and run `just gate`.

## Required

- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - proves stock `release-plz` direct publish, bump-race recovery, semver backports, and back-sync end-to-end on `kixel-ai/rind`
- [Uniform main/stable back-sync workflow, opt-out, and preview gate](/quest/m0/ci/release-check-target.md) - shared `stable` back-sync workflow and preview freshness check

## Related

- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - sibling non-`release-plz` cutover for `kixel-ai/quest`
