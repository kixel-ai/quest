# [S] Gate promotions to stable on zero unresolved test skips

## Goal

Add `quest check --release` (enforced on every `main -> stable` promotion candidate) so promotions from `main` to `stable` fail if any unresolved skip quest exists under `quest/m0/flaky/` or `quest/m0/broken/`, or if any source skip annotation (`#[ignore = ...]`, `test.skip`, `pytest.mark.skip`, etc.) references a quest skip path, forcing every quarantined test to be fixed or deliberately deleted before shipping. Ordinary PRs targeting `main` remain unblocked, and backports targeting `stable` are never blocked by skips sitting on `main`. Additionally, `quest check --base <ref>` rejects new quest-referencing skip annotations introduced by ordinary PRs outside trusted fixer/triage PRs or explicit maintainer sign-off.

Non-goals: auto-skipping deterministically broken tests on `main` (those are fixed or reverted, never skipped), or adding maintainer waiver files/expiry machinery.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign):

- ✅ Block `main -> stable` promotions on both `quest/m0/flaky/` (queue and nightly confirmed-flake auto-skips) and `quest/m0/broken/` (any explicitly tracked broken-test skip) with no waiver escape hatch (rejected: blocking only on `broken/` while letting flaky debt accumulate across releases; adding a time-boxed waiver config in `quest.toml`).
- ✅ Deterministic nightly failures on `main` are fixed or reverted, never auto-skipped; only confirmed flaky tests are auto-skipped into `quest/m0/flaky/` (by `quest land` today and [alert triage](/quest/m1/alert-triage.md) in `m1`). Checking both `quest/m0/flaky/` and `quest/m0/broken/` ensures any manually tracked skip is equally release-blocking.

Implementation notes:

- In `packages/cli` (`quest check`):
  - Add `--release` flag: fail with a clear list of every open quest file under `quest/m0/flaky/` and `quest/m0/broken/` AND scan tracked source files for skip annotations referencing `/quest/m0/flaky/` or `/quest/m0/broken/` (catching orphaned skips whose quest file was deleted without re-enabling or removing the test).
  - In `quest check --base <ref>`: detect newly added skip annotations matching `/quest/m0/(flaky|broken)/` in the diff; allow them only when the commit/PR is a trusted `quest-land/flaky-*` or `alert-triage` disable (or explicitly opted in via a review/check flag), preventing ordinary PRs from silencing failing tests.
- Wire `quest check --release` into the `release-gate` check for `main -> stable` promotion candidates (skipped for backports whose base is `stable` and whose tree contains no skips).

Tests: unit and CLI tests verifying `quest check --release` passes on a clean tree, fails when a `quest/m0/flaky/*.md` or `quest/m0/broken/*.md` file exists, fails when a source file retains an orphaned `#[ignore = "flaky: /quest/m0/flaky/foo.md"]` or `test.skip` comment after the quest is removed, passes on a `stable` backport branch that lacks `main`'s skip files, and `quest check --base` rejects a newly added quest-skip annotation on an ordinary branch.

## Related

- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - adds confirmed-flake nightly auto-skipping into `quest/m0/flaky/`
- [Stable branch promotion and release gate](/quest/m0/ci/release-check-target.md) - runs `quest check --release` on every `main -> stable` promotion candidate
