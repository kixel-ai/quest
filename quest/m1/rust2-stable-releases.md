# [M] Adopt rust2-release on stable after the stock release spike

## Goal

Switch the shared Rust library release workflow to `rust2-release` once it ships and the stock `release-plz` rollout has proved promotion, backports, and back-sync.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan Quest’s shared workflow integration after the stock rollout. The upstream release epic owns the tool and leaves fleet integration to consumers (rejected: Close and revisit after publication).

Wire the published tool's `pre-release` hook to `quest check --release` in the exact candidate checkout being published. Check that candidate’s skip annotations and fetch fresh `main` for the m0 blockers on every attempt. Verify the shared workflow holds a patch-only direct publish when an m0 blocker appears after promotion or before a publish resumes, and that a breaking cut produces one gated Release PR. The tool owns bump commits, publish resumption, and crate tags.

Generate the breaking Release PR's `MIGRATE.md` from `rust2-release plan --json` through the existing Quest harness. Keep stock compatibility in shared release checks and back-sync until the affected consumers have switched. Coordinate the `stable` App bypass with the `repo-settings` owner. Consumer adoption stays with each repository, including preserving Rind's `rind-python-v<version>` tag before its switch.

## Waiting

- kixel-ai/rust2: wait for a published binary with the gated patch, breaking-cut, and JSON plan contracts. Verify the three flows using the release from the [upstream epic](https://github.com/kixel-ai/rust2/tree/main/quest/m1/release).

## Required

- [Uniform stable rollout](/quest/m0/ci/release-check-target.md) - validates the stock release path first

## Closes

- [#1296](https://github.com/kixel-ai/quest/issues/1296)
