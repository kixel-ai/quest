# [S] Gate promotions to stable on zero unresolved test skips

## Goal

Add `quest check --release` (enforced on every `main -> stable` promotion candidate) so promotions from `main` to `stable` fail if any unresolved child skip quest exists under `quest/m0/flaky/` or `quest/m0/broken/` (excluding epic `README.md` files), or if any real test source contains a framework skip annotation referencing a quest skip path, forcing every quarantined test to be fixed or deliberately deleted before shipping. Ordinary PRs targeting `main` remain unblocked, and backports targeting `stable` are never blocked by skips sitting on `main`. Additionally:

- `quest check --base <ref>` rejects new quest-referencing skip annotations introduced by ordinary PRs unless authored by a trusted authenticated bot identity (the repository's `quest land` watcher / Kixel Quest App identity) or carrying explicit maintainer sign-off—never trusting a user-chosen branch name.
- Automatic flaky test-disable PRs (`quest land` and [alert triage](/quest/m1/alert-triage.md)) are restricted strictly to `main`; flakes on `stable` queue candidates never auto-open a disable PR against `stable` and instead surface for a root-cause fix or revert so a skipped test can never land on `stable` and trigger publishing or deployment.

Non-goals: auto-skipping deterministically broken tests on `main` (those are fixed or reverted, never skipped), or adding maintainer waiver files/expiry machinery.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign):

- ✅ Block `main -> stable` promotions on both `quest/m0/flaky/` (queue and nightly confirmed-flake auto-skips) and `quest/m0/broken/` (any explicitly tracked broken-test skip) with no waiver escape hatch (rejected: blocking only on `broken/` while letting flaky debt accumulate across releases; adding a time-boxed waiver config in `quest.toml`).
- ✅ Deterministic nightly failures on `main` are fixed or reverted, never auto-skipped; only confirmed flaky tests on `main` are auto-skipped into `quest/m0/flaky/` (by `quest land` today and [alert triage](/quest/m1/alert-triage.md) in `m1`). Checking both `quest/m0/flaky/` and `quest/m0/broken/` ensures any manually tracked skip is equally release-blocking.

Implementation notes:

- In `packages/cli` (`quest check`):
  - Add `--release` flag:
    1. Count only child quest `.md` files under `quest/m0/flaky/` and `quest/m0/broken/`, explicitly ignoring epic `README.md` files (`land-watch-flaky.ts`'s `FLAKY_EPIC` creates `quest/m0/flaky/README.md`, which remains valid when empty of children).
    2. Scan test source files for actual framework skip syntax referencing `/quest/m0/(flaky|broken)/` (anchored to real test-skip directives such as Rust `#[ignore = "..."]`, JS/TS `test.skip(` / `it.skip(` / `describe.skip(` with adjacent comment, Python `@pytest.mark.skip(...)`, Go `t.Skip(...)`) while excluding documentation/prompt directories (`assets/`, `docs/`, `*.md`) and fixture string literals, so this repository's own `assets/land-fix.md` and `test/land-watch.test.ts` never trigger false positives.
  - In `quest check --base <ref>`: detect newly added framework skip annotations referencing `/quest/m0/(flaky|broken)/` in the diff; permit them ONLY when verified by authenticated identity (e.g. the Kixel Quest App / `moq-bot` PR author or signed watcher commit passed by the trusted queue check) or explicit maintainer opt-in, never by branch name prefix (`quest-land/flaky-*` is author-controlled).
- In `packages/cli/src/land-watch-fix.ts` / `land-watch-flaky.ts`: guard automatic flaky-disable PR creation so it only triggers when the queue base is the repository's `merge` branch (`main`), never `stable`; a repeated flake on `stable` hands back with diagnosis for a fix or revert.
- Wire `quest check --release` into the `release-gate` check for `main -> stable` promotion candidates (skipped for backports whose base is `stable` and whose tree contains no skips).

Tests: unit and CLI tests verifying `quest check --release` passes on a clean tree including `quest/m0/flaky/README.md` alone, passes on `kixel-ai/quest`'s own tree (with `assets/land-fix.md` and `test/land-watch.test.ts` untouched), fails when a child quest exists under `quest/m0/flaky/` or `quest/m0/broken/`, fails when a test file retains an orphaned `#[ignore = "flaky: /quest/m0/flaky/foo.md"]` after the quest is deleted, and passes on a `stable` backport branch lacking `main`'s skip files; verify `quest check --base` rejects a newly added quest-skip annotation even on a user-pushed `quest-land/flaky-x` branch and allows it only for a verified bot identity or explicit maintainer opt-in; and verify `land-watch` never opens a flaky-disable PR against `stable`.

## Related

- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - adds confirmed-flake nightly auto-skipping on `main` into `quest/m0/flaky/`
- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - runs `quest check --release` on every `main -> stable` promotion candidate
