# [S] Add stable branch key, weekly tier, release_gate opt-out, and nightly cache defaults to manifest.ts

## Goal

Update `packages/core/src/core/manifest.ts` (and `README.md` + `test/manifest.test.ts`) with the `main`/`stable` release and nightly tier schema needed by [spike-warm-nightly.md](/quest/m0/ci/spike-warm-nightly.md), [nightly-batch.md](/quest/m0/ci/nightly-batch.md), and [release-check-target.md](/quest/m0/ci/release-check-target.md):

- Rename `[repo].release` to `[repo].stable` (defaulting to `"stable"`, with an unknown-key diagnostic for `release` pointing directly to `stable`).
- Add `"weekly"` to `TASK_TIERS` as a non-cumulative tier (`--tier weekly` selects **only** `weekly` tasks without rerunning earlier tiers, and `weekly` tasks are never included in `gate`, `nightly`, or `release-gate`).
- Add `release_gate = false` opt-out (default `true`) on `nightly` tasks so signal-only nightly suites run on the nightly schedule while staying excluded from `--tier release-gate`, Promotion PR gating, and red-suite filing, and reject manifests where any release-gating task depends directly or transitively (`after`) on an opted-out task.
- Allow deterministic Nix `nightly` and `release-gate` tasks to opt into (or default to) `cache = true` while keeping `weekly` and time-based/non-hermetic tasks at `cache = false`, so `main` nightlies populate remote passes reused by `main -> stable` promotions.

Non-goals: wiring GitHub Actions workflows or creating `stable` branches (owned by [spike-warm-nightly.md](/quest/m0/ci/spike-warm-nightly.md), [nightly-batch.md](/quest/m0/ci/nightly-batch.md), and [release-check-target.md](/quest/m0/ci/release-check-target.md)).

## Plan

Split 2026-12-10 from `spike-warm-nightly.md`, `nightly-batch.md`, and `release-check-target.md` to eliminate a circular prerequisite (the first two depended on `weekly` and `release_gate = false` while `release-check-target.md` defined them and required `nightly-batch.md`).

Implementation notes:

- Pre-production direct change in `packages/core/src/core/manifest.ts` (no migration shim; unknown key `release` fails with a diagnostic naming `stable`).
- Update `README.md` manifest documentation and `quest.toml` if any key changes apply.
- Tests: unit tests in `test/manifest.test.ts` covering `[repo].stable` default and `release` diagnostic, `"weekly"` tier selection/exclusion from `release-gate`, `release_gate = false` exclusion and transitive `after` rejection, and `cache = true`/`false` defaults across `nightly`, `release-gate`, and `weekly` tiers.

## Related

- [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) - measures warm `nightly` caching enabled by this schema
- [Warm, scoped nightly batches](/quest/m0/ci/nightly-batch.md) - filters release-gating suites using `weekly` and `release_gate = false`
- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - uses `[repo].stable` and `release-gate` tier selection
