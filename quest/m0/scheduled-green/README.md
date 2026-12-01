# Scheduled CI on main passes every run

## Goal

Every scheduled workflow on `main` passes on every run: Windows (`windows.yml`, the `[tasks.windows]` nightly task through `platform.yml` on `windows-2022` and `windows-11-arm`) and Release (`release.yml`'s daily cut, including its post-publish `install-check` legs). A red scheduled run then means a new break, and its suite's alert is worth reading. Once #1154's `release-checks.yml` lands, the Windows suite is one of this repository's release checks, so while it is red no cut can ship. Today `release.yml` publishes after its per-target binary checks, not the Windows suite.

Non-goals: batching, alerts, and the release gate itself, which [#1154](https://github.com/kixel-ai/quest/pull/1154) plans in `quest/m0/ci/nightly-batch.md` and `quest/m0/ci/release-candidate-checks.md`.

## Plan

Decided 2026-11-30 (maintainer, cross-repo CI planning in kixel-ai/dotfiles): heavy suites run on `main` every 6 h whenever `main` changed, in coalesced batches, and there is no quarantine list: each red scheduled workflow or job is fixed or deliberately removed.

Amended 2026-12-01 (maintainer, the cross-repo release model):

- ✅ Nightly batches are signal and alerts only: suites scoped to their changed inputs in a `batch` or `weekly` tier, alerts per suite, and no nightly-green check (rejected: releasing only a commit a batch found green, and carrying verdicts across commits).
- ✅ Every release candidate runs the repository's release checks, one reusable `release-checks.yml` holding its nightly suites less interop and weekly suites, on itself before it ships or lands; a direct cut runs it on the commit it publishes (rejected: reading scheduled runs' verdicts).
- ✅ Weekly suites are signal only, and interop never gates a release.
- ✅ Aim the release checks at about 20 minutes, not as a hard gate, through an m0 optimization quest with measured job times ([Release checks in about 20 minutes](/quest/m0/ci/release-checks-speed.md)).
- ✅ Drop x86_64 macOS from CI, release checks, and release artifacts ([Drop Intel macOS](/quest/m0/ci/drop-intel-macos.md)).

So this epic no longer holds releases on scheduled runs: it fixes the red runs because each one is a real break, and because the Windows suite, once it is a release check, would block every cut.

Triage of scheduled runs on `main`, 2026-11-23..30 (Windows 1/7 green, 96% red over 30 days; Release 6/7 green, the latest red):

- The Windows runs through 2026-11-28 failed in the native suite (EPERM renames in the response cache, `git add` of an over-long path, short-path temp directories, services needing `quest` on PATH). [#980](https://github.com/kixel-ai/quest/pull/980) fixed those a minute after the 2026-11-28 run's head, and the 2026-11-29 run passed on both architectures. Nothing is left to plan for them.
- The 2026-11-30 Windows run and the 2026-11-30 Release run fail on two live causes, one quest each in this epic: `setup-bun` restoring Bun to the wrong drive on Windows ARM runners (both workflows), and the gated pin-bump tests from [#1059](https://github.com/kixel-ai/quest/pull/1059) on Windows.

This epic completes when every child lands and the next scheduled Windows and Release runs on `main` pass.
