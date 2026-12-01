# Scheduled CI on main passes every run

## Goal

Every scheduled workflow on `main` passes on every run: Windows (`windows.yml`, the `[tasks.windows]` nightly task through `platform.yml` on `windows-2022` and `windows-11-arm`) and Release (`release.yml`'s daily cut, including its `install-check` legs). A red scheduled run then means a new break, which matters because a red nightly task blocks releases and there is no quarantine list: each red scheduled workflow or job is fixed or deliberately removed.

Non-goals: CI batching and the release gate itself, planned in [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md).

## Plan

Decided 2026-11-30 (maintainer, cross-repo CI planning in kixel-ai/dotfiles): heavy suites run on `main` every 6 h whenever `main` changed, in coalesced batches, and a red nightly task blocks releases until it is fixed, with no quarantine list.

Triage of scheduled runs on `main`, 2026-11-23..30 (Windows 1/7 green, 96% red over 30 days; Release 6/7 green, the latest red):

- The Windows runs through 2026-11-28 failed in the native suite (EPERM renames in the response cache, `git add` of an over-long path, short-path temp directories, services needing `quest` on PATH). [#980](https://github.com/kixel-ai/quest/pull/980) fixed those a minute after the 2026-11-28 run's head, and the 2026-11-29 run passed on both architectures. Nothing is left to plan for them.
- The 2026-11-30 Windows run and the 2026-11-30 Release run fail on two live causes, one quest each in this epic: `setup-bun` restoring Bun to the wrong drive on Windows ARM runners (both workflows), and the gated pin-bump tests from [#1059](https://github.com/kixel-ai/quest/pull/1059) on Windows.

This epic completes when both children land and the next scheduled Windows and Release runs on `main` pass.
