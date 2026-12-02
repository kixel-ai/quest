# [XS] Scheduled CI on main passes every run

## Goal

Every scheduled workflow on `main` passes on every run: Windows (`windows.yml`, the `[tasks.windows]` nightly task through `platform.yml` on `windows-2022` and `windows-11-arm`) and Release (`release.yml`'s daily cut, including its post-publish `install-check` legs). A red scheduled run then means a new break, and its suite's alert is worth reading. Once `stable`'s `release-gate` queue runs it ([Uniform main/stable promotion](/quest/m0/ci/release-check-target.md)), the Windows suite is one of this repository's release checks, so while it is red no promotion to `stable` can land. Today `release.yml` publishes after its per-target binary checks, not the Windows suite.

Non-goals: batching, alerts, and the release gate itself, which [Warm nightly batches](/quest/m0/ci/nightly-batch.md) and [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md) plan.

## Plan

Decided 2026-11-30 (maintainer, cross-repo CI planning in kixel-ai/dotfiles): heavy suites run on `main` every 6 h whenever `main` changed, in coalesced batches, and there is no quarantine list: each red scheduled workflow or job is fixed or deliberately removed.

Amended 2026-12-01 (maintainer, the cross-repo release model):

- ✅ Nightly batches are signal and alerts only: suites scoped to their changed inputs in a `batch` or `weekly` tier, alerts per suite, and no nightly-green check (rejected: releasing only a commit a batch found green, and carrying verdicts across commits).
- ✅ Every release candidate runs the repository's release checks on itself before it ships or lands (rejected: reading scheduled runs' verdicts). The same day's later decision in [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md) makes those checks `stable`'s `release-gate` merge queue (nightly suites less weekly ones), replacing the earlier plan of a reusable `release-checks.yml` on single-branch release candidates and direct cuts.
- ✅ Weekly suites are signal only, and interop never gates a release.
- ✅ Aim the release checks at about 20 minutes, not as a hard gate, through an m0 optimization quest with measured job times ([Release checks in about 20 minutes](/quest/m0/ci/release-checks-speed.md)).
- ✅ Drop x86_64 macOS from CI, release checks, and release artifacts.

So this no longer holds releases on scheduled runs: it fixes the red runs because each one is a real break, and because the Windows suite, once it is a release check, would block every promotion to `stable`.

Triage of scheduled runs on `main`, 2026-11-23..30 (Windows 1/7 green, 96% red over 30 days; Release 6/7 green, the latest red):

- The Windows runs through 2026-11-28 failed in the native suite (EPERM renames in the response cache, `git add` of an over-long path, short-path temp directories, services needing `quest` on PATH). [#980](https://github.com/kixel-ai/quest/pull/980) fixed those a minute after the 2026-11-28 run's head, and the 2026-11-29 run passed on both architectures. Nothing is left to plan for them.
- The 2026-11-30 Windows run and the 2026-11-30 Release run fail on two causes: `setup-bun` restoring Bun to the wrong drive on Windows ARM runners (both workflows; fixed by [#1170](https://github.com/kixel-ai/quest/pull/1170)), and the gated pin-bump tests from [#1059](https://github.com/kixel-ai/quest/pull/1059) on Windows, fixed by [#1173](https://github.com/kixel-ai/quest/pull/1173), with a Windows rollout-path fix in the start sweep.
- `test/agent.test.ts` crashed its worker on Windows too ([#1178](https://github.com/kixel-ai/quest/issues/1178)): its stop-while-queued test stood in for the detached runner with the test process's own pid, which `taskkill` ended. Fixed by [#1173](https://github.com/kixel-ai/quest/pull/1173), so that PR's Windows run is the first to pass the whole suite.

The [2026-12-02 scheduled Release run](https://github.com/kixel-ai/quest/actions/runs/46794441022) passed, including all Windows `install-check` jobs. The [2026-12-02 scheduled Windows run](https://github.com/kixel-ai/quest/actions/runs/46820786719) failed on x64 and Arm64 after [#1202](https://github.com/kixel-ai/quest/pull/1202) added tests in `test/review-gateways.test.ts`. Four cases broke because the fixtures put unescaped native paths in TOML and the working-directory assertion expected a path with forward slashes. [#1243](https://github.com/kixel-ai/quest/pull/1243) escaped native paths in the fixtures and changed the assertion to compare the working directory decoded from the generated TOML. On native Windows x64 with Bun 1.4.4, the four failures reproduced at the scheduled run's head and all four cases passed at the fix commit.

## Waiting

- GitHub Actions: Verify that a scheduled Windows run on `main` containing [#1243](https://github.com/kixel-ai/quest/pull/1243) passes on x64 and Arm64.
