# [M] Uniform main/stable promotion, release-gate queue, and back-sync contract

## Goal

Standardize every managed repository on two protected branches—`main` (fast `gate` merge queue, dev/slop playground) and `stable` (renamed from `release`; thorough `release-gate` merge queue)—eliminating single-branch release-pick ref hacks (`quest-release/<base>/`) and double-matrix release-plz runs:

- **Schema (`packages/core/src/core/manifest.ts`):** rename `[repo].release` to `[repo].stable` (defaulting to `"stable"` so every repository has a `stable` branch) and add `"weekly"` to `TASK_TIERS` (selecting only weekly tasks, never included by `release-gate`).
- **Promotion (`main -> stable`):** refreshed by a passing coalesced nightly with zero version bumps, always requiring a manual maintainer merge (never auto-merged), gated on `quest check --release` ([zero-skip gate](/quest/m0/ci/zero-skip-gate.md)), and verified on `stable`'s merge queue running `release-gate` (reusing warm passes from `main`'s green nightly via `task-cache-remote`).
- **Publishing (`stable -> publish/deploy`):**
  - Libraries (`moq`, `rind`, `rust2`, `crabx`) run stock upstream `release-plz` on `stable` (with warm `mbx`, never on `main` pushes). A `release-plz` bump-only PR on `stable` (strictly verified to touch only manifest version/dependency-version fields, lockfiles, and `CHANGELOG.md`) runs a fast-path check (`gate` + package dry-run) instead of re-running the full cross-arch release matrix that just passed on `stable`, then publishes on land.
  - Services and apps (`moq.pro`, `hang.live`, `quest`, `studio`, `kixel.ai`) deploy or tag directly when `stable` advances.
- **Backports (`cherry-pick -> stable`):** manual or bot cherry-picks from `main` target `stable` directly (unblocked by breaking slop or unresolved skips on `main`), verified by `stable`'s `release-gate` plus `cargo-semver-checks` / API diff denying breaking API changes.
- **Back-sync (`stable -> main`):** when `stable` advances with commits `main` lacks (version bumps, `CHANGELOG.md`, backports), a low-risk `stable -> main` merge PR (merge commit, never squashed) is opened automatically and queued normally so `quest land`'s fixer resolves trivial lockfile/changelog conflicts without manual `--admin` merges.
- **Retire `kixel.quest release` scheduled-run gating (`packages/web/src/release.ts`):** once every repository lands releases through `stable`'s merge queue, retire `RISK.md`'s `## Releases` scheduled-run blocker (keeping `release.ts` clean until migration finishes).

Non-goals: per-repository rollout across the other 7 repositories (tracked as follow-ups gated on the `rind` spike), or retiring `moq-dev/moq`'s `version.json` `phase` lock before the `rind` spike completes.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign, superseding 2026-11-30's scheduled-run `kixel.quest release` gate and closing [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)):

- ✅ Every repository adopts `main` + `stable` (renamed from `release`), dropping [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)'s `quest-release/<base>/` single-branch ref-prefix hack (rejected: `main`-only repos for apps/CLIs or Rust-only libraries; keeping the branch name `release`).
- ✅ Two-step flow for libraries (`main -> stable` promotion refreshed by green nightly with zero version bumps, then stock upstream `release-plz` on `stable` with a bump-only fast-path check); one-step `main -> stable` for services and apps (rejected: custom `release-plz update` wrapper collapsing both steps into one PR, which rebuilds bumped workspace crates on promotion and cuts one version per backport).
- ✅ Every `main -> stable` promotion requires a manual maintainer merge (`main` is the dev/slop playground, including for `moq.pro`, and never auto-promotes) (rejected: auto-queuing `main -> stable` on a cron).
- ✅ Automated low-risk `stable -> main` merge PR (merge commit, resolved by the land fixer) syncs published versions and `CHANGELOG.md` back after `stable` advances; defer deciding on `moq-dev/moq`'s `version.json` `phase` lock until after [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md) (rejected: keeping manual `--admin` `stable -> main` back-merges).

Implementation notes:

- Update `packages/core/src/core/manifest.ts` directly (pre-production, no shims): rename `[repo].release` to `[repo].stable` (default `"stable"`), add `"weekly"` to `TASK_TIERS` (excluded from `release-gate`, selected only when running `--tier weekly`), and allow deterministic Nix `nightly`/`release-gate` tasks to cache passes.
- Ship the deterministic bump-only diff classifier (reused from [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md)) as a CLI helper or reusable workflow step: returns true ONLY when every changed line in the PR diff against `stable` is a package version/internal-dep version edit in `Cargo.toml`/`package.json`/`pyproject.toml`/version files, matching lockfile entries, or `CHANGELOG.md`; any code, feature, build-script, or workflow edit forces full `release-gate`.
- Ship a reusable GitHub Actions workflow (or CLI step) for opening/updating the low-risk `stable -> main` merge-commit PR whenever `stable` is ahead of `main`.
- Update `quest`'s own `quest.toml` and workflows to use `main` + `stable` (retiring daily cron cuts from `main` in `.github/workflows/release.yml` in favor of publishing when `stable` advances).
- Keep existing `packages/web/src/release.ts` working cleanly during transition (ignoring `cancelled` runs and non-default-branch probes if still active on any unmigrated repo) and delete `RISK.md` `## Releases` once all repos land through `stable`.

Tests: unit tests for `manifest.ts` (`[repo].stable` default and `"weekly"` tier selection); unit tests for the bump-only diff classifier (pure version/lockfile/changelog diff passes; any code/feature/build/workflow change fails and forces full `release-gate`); integration test against fake GitHub verifying a `main -> stable` promotion fails `quest check --release` when `quest/m0/flaky/` is non-empty, passes when clean, and a `stable` advance opens a `stable -> main` merge-commit PR.

## Required

- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - proves the two-step library flow, bump-only fast path, backports, and automated `stable -> main` back-sync end-to-end
- [Gate promotions to stable on zero unresolved test skips](/quest/m0/ci/zero-skip-gate.md) - enforces zero unresolved skips on `main -> stable` promotions

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - refreshes the open `main -> stable` Promotion PR when a coalesced nightly passes
- [Coalesced nightly runs and stable merge queue](/quest/m1/ci/nightly-release.md) - moves `stable` queue orchestration and scheduling into Kixel Quest
