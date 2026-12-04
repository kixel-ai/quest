# [M] Adopt rust2-release on stable after the stock release spike

## Goal

Switch the shared Rust library release workflow to `rust2-release` once it ships and the stock `release-plz` rollout has proved promotion, backports, and back-sync.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan Quest’s shared workflow integration after the stock rollout. The upstream release epic owns the tool and leaves fleet integration to consumers (rejected: Close and revisit after publication).

Wire the published tool's `pre-release` hook to `quest check --release` in the exact candidate checkout being published. Check that candidate’s skip annotations and fetch fresh `main` for the m0 blockers on every attempt. Run it from the shared 6-hour scheduled publish on `stable`, which publishes every bump directly, breaking ones included, with no Release PR. Verify that workflow holds a direct publish when an m0 blocker appears after promotion or before a publish resumes. The tool owns bump commits, publish resumption, and crate tags.

Generate the migration notes from `rust2-release plan --json` through the existing Quest harness when the nightly refresh finds a breaking bump, putting them in the Promotion PR body beside the version preview, so the maintainer reviews them before merging. The scheduled publish copies them into that release's notes, so no model runs beside publish credentials and the pinned promotion branch carries no extra commit. Keep stock compatibility in shared release checks and back-sync until the affected consumers have switched. Coordinate the `stable` App bypass with the `repo-settings` owner. Consumer adoption stays with each repository, including preserving Rind's `rind-python-v<version>` tag before its switch.

Decided 2026-12-04 (maintainer, `/quest-plan` of scheduled releases; see [the shared contract](/quest/m0/ci/release-check-target.md)): ✅ breaking bumps publish directly like patches, since merging the promotion chose them, and the migration notes move to the Promotion PR body, shipping as release notes (rejected: a gated breaking Release PR; generating it at publish time, unreviewed and beside publish credentials; dropping it).

## Waiting

- kixel-ai/rust2: wait for a published binary that publishes breaking bumps directly with no Release PR and plans an unmerged promotion candidate as JSON ([kixel-ai/rust2#1346](https://github.com/kixel-ai/rust2/issues/1346)). Until then, keep the stock publisher. Verify a patch publish, a breaking publish, and the JSON plan using the release from the [upstream epic](https://github.com/kixel-ai/rust2/tree/main/quest/m1/release).

## Required

- [Uniform stable rollout](/quest/m0/ci/release-check-target.md) - validates the stock release path first

## Closes

- [#1296](https://github.com/kixel-ai/quest/issues/1296)
