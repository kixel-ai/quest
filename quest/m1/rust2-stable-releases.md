# [M] Adopt rust2-release on stable after the stock release spike

## Goal

Move the shared Rust library release workflow to `rust2-release` when its upstream release epic ships and the stock `release-plz` rollout has proved promotion, backports and back-sync.

## Plan

Exercise a patch without a release PR and a breaking cut with one gated release PR. For the patch, validate the post-bump hook and `cargo publish --dry-run`, check fresh `main` for m0 blockers before pushing the bump and again before publication or resuming, and resume only the verified bump SHA. Publish via crates.io OIDC and tag each crate after its version appears in the index. Test a blocker filed between promotion and retry.

For a breaking cut, carry bumped manifests, hook output, and `rust2-release plan --json` diagnostics into the release PR. Generate `MIGRATE.md` from those diagnostics through the existing Quest harness. Remove per-crate `CHANGELOG.md` from bump-only classification and back-sync conflict handling at cutover. Preserve Rind’s Python release tag producer before switching that repository. Coordinate the release App’s narrow `stable` ruleset bypass with the owner of `repo-settings`.

## Waiting

- Maintainer: Should Quest track the Rust library release-tool handoff separately from the stock stable rollout? [Issue 1296](https://github.com/kixel-ai/quest/issues/1296)
  - Import the post-rollout handoff (Recommended) - Quest owns shared release checks and back-sync that the upstream tool cannot update.
  - Close as upstream-owned - avoids a second tracker but leaves the Quest-side cutover without an owner.
- kixel-ai/rust2: verify the release binary implements the patch, breaking-cut and JSON plan contracts from the [release epic](https://github.com/kixel-ai/rust2/tree/main/quest/m1/release) on a published version before cutover.

## Required

- [Uniform stable rollout](/quest/m0/ci/release-check-target.md) - validates the stock release path first

## Closes

- [#1296](https://github.com/kixel-ai/quest/issues/1296)
