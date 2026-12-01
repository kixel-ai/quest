# [M] Uniform main/stable promotion, release-gate queue, and back-sync contract

## Goal

Standardize every managed repository on two protected branches—`main` (fast `gate` merge queue, dev/slop playground) and `stable` (renamed from `release`; thorough `release-gate` merge queue)—eliminating single-branch release-pick ref hacks (`quest-release/<base>/`) and double-matrix release-plz runs:

- **Schema (`packages/core/src/core/manifest.ts`):** rename `[repo].release` to `[repo].stable` (defaulting to `"stable"` so every repository has a `stable` branch, with the unknown-key error for `release` pointing directly to `stable`, updating `README.md` and `test/manifest.test.ts`), and add `"weekly"` to `TASK_TIERS` (selecting only weekly tasks, never included by `release-gate`).
- **Promotion (`main -> stable`):** refreshed by a passing coalesced nightly only when `main` and `stable` have a **non-empty tree diff** (never commit ancestry alone) and every nightly suite passed at that head, with zero version bumps, always requiring a manual maintainer merge (never auto-merged), gated on `quest check --release` ([zero-skip gate](/quest/m0/ci/zero-skip-gate.md)), and verified on `stable`'s merge queue running `release-gate` (reusing warm passes from `main`'s green nightly via `task-cache-remote`).
- **Publishing (`stable -> publish/deploy`):**
  - Libraries (`moq`, `rind`, `rust2`, `crabx`) run stock upstream `release-plz` on `stable` (with warm `mbx`, never on `main` pushes). A `release-plz` bump-only PR on `stable` (strictly verified to touch only manifest version/dependency-version fields, lockfiles, and `CHANGELOG.md`) runs a fast-path check (`gate` + package dry-run) instead of re-running the full cross-arch release matrix that just passed on `stable`, then publishes on land.
  - Services and apps (`moq.pro`, `hang.live`, `quest`, `studio`, `kixel.ai`) deploy or tag directly when `stable` advances (moving `quest`'s `.github/workflows/release.yml` and production `.github/workflows/deploy.yml` cutover onto `stable`).
- **Backports (`cherry-pick -> stable`):** manual or bot cherry-picks from `main` target `stable` directly (unblocked by breaking slop or unresolved skips on `main`), verified by `stable`'s `release-gate` plus `cargo-semver-checks` / API diff denying breaking API changes.
- **Back-sync (`stable -> main`):** when `stable` advances and has a **non-empty tree diff** against `main` (`git diff --quiet main...stable` fails—preventing empty merge-commit loops after a promotion), open or update a low-risk merge-commit PR from a dedicated bot-owned branch (`quest-sync/stable-to-main`, pinned to the `stable` commit rather than using protected `stable` as the PR head) so `quest land`'s fixer can repair trivial lockfile/changelog conflicts on that bot branch without ever pushing to `stable` or needing `--admin` merges. Document the narrow merge-commit exception for `main -> stable` promotions and `stable -> main` back-syncs while keeping squash merges for all ordinary PRs.
- **Legacy `kixel.quest release` transition (`packages/web/src/release.ts`):** while any unmigrated repository still requires `kixel.quest release`, exclude `weekly` workflows (and `cancelled` runs / non-default-branch probes) from its scheduled-run scan so adding a signal-only weekly workflow never blocks releases; remove the legacy `kixel.quest release` check requirement per repository as it adopts `stable`'s queue, and delete `RISK.md` `## Releases` once all repositories migrate.

Non-goals: per-repository rollout across the other 7 repositories (tracked as follow-ups gated on the `rind` spike), or retiring `moq-dev/moq`'s `version.json` `phase` lock before the `rind` spike completes.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign, superseding 2026-11-30's scheduled-run `kixel.quest release` gate and closing [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)):

- ✅ Every repository adopts `main` + `stable` (renamed from `release`), dropping [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)'s `quest-release/<base>/` single-branch ref-prefix hack (rejected: `main`-only apps/CLIs or Rust-only libraries; keeping the branch name `release`).
- ✅ Two-step flow for libraries (`main -> stable` promotion refreshed by green nightly with zero version bumps, then stock upstream `release-plz` on `stable` with a bump-only fast-path check); one-step `main -> stable` for services and apps (rejected: custom `release-plz update` wrapper collapsing both steps into one PR, which rebuilds bumped workspace crates on promotion and cuts one version per backport).
- ✅ Every `main -> stable` promotion requires a manual maintainer merge (`main` is the dev/slop playground, including for `moq.pro`, and never auto-promotes) (rejected: auto-queuing `main -> stable` on a cron).
- ✅ Automated low-risk `stable -> main` merge PR from a bot-owned branch (`quest-sync/stable-to-main`, merge commit, resolved by the land fixer) syncs published versions and `CHANGELOG.md` back only on a non-empty tree diff; defer deciding on `moq-dev/moq`'s `version.json` `phase` lock until after [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md) (rejected: keeping manual `--admin` `stable -> main` back-merges; using protected `stable` directly as the PR head; triggering on commit ancestry alone).

Implementation notes:

- Update `packages/core/src/core/manifest.ts` directly (pre-production, no shims): rename `[repo].release` to `[repo].stable` (default `"stable"`, with a clear diagnostic pointing `release` to `stable`), update `README.md` and `test/manifest.test.ts`, add `"weekly"` to `TASK_TIERS` (excluded from `release-gate`, selected only when running `--tier weekly`), and allow deterministic Nix `nightly`/`release-gate` tasks to cache passes.
- Ship the deterministic bump-only diff classifier (reused from [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md)) as a CLI helper or reusable workflow step: returns true ONLY when every changed line in the PR diff against `stable` is a package version/internal-dep version edit in `Cargo.toml`/`package.json`/`pyproject.toml`/version files, matching lockfile entries, or `CHANGELOG.md`; any code, feature, build-script, or workflow edit forces full `release-gate`.
- Ship a reusable GitHub Actions workflow (or CLI step) for opening/updating the low-risk `quest-sync/stable-to-main -> main` merge-commit PR whenever `stable` and `main` have a non-empty tree diff (and closing/skipping if the trees match). Restrict fixer pushes to `quest-sync/stable-to-main`, never `stable`.
- In `kixel-ai/quest`: create `stable`, wire `windows.yml`'s promotion refresh to `main -> stable`, move `.github/workflows/release.yml` and production `.github/workflows/deploy.yml` (plus its production environment ref restriction) to trigger on `stable` advances instead of `main` pushes/crons, and document the narrow merge-commit exception for promotions and back-syncs while retaining squash merges for ordinary PRs.
- In `packages/web/src/release.ts`: exclude `weekly` scheduled workflows (and `cancelled` runs / non-default-branch probes) so staggered weekly adoption never trips the legacy check before a repository migrates to `stable`'s queue.

Tests: unit tests for `manifest.ts` (`[repo].stable` default, diagnostic on legacy `release` key, and `"weekly"` tier selection); unit tests for the bump-only diff classifier (pure version/lockfile/changelog diff passes; any code/feature/build/workflow change fails and forces full `release-gate`); unit test verifying `release.ts` ignores `weekly` scheduled workflows; integration test against fake GitHub verifying a `main -> stable` promotion fails `quest check --release` when `quest/m0/flaky/` has a child quest, passes when clean, does NOT open a back-sync or re-promotion PR when the tree diff is empty after a merge commit, opens a back-sync PR from `quest-sync/stable-to-main` (never `stable`) when `stable` adds version/changelog commits, and routes fixer edits only to `quest-sync/stable-to-main`.

## Required

- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - proves the two-step library flow, bump-only fast path, backports, and automated `stable -> main` back-sync end-to-end
- [Gate promotions to stable on zero unresolved test skips](/quest/m0/ci/zero-skip-gate.md) - enforces zero unresolved skips on `main -> stable` promotions

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - provides the warm hosted batch and Promotion PR refresh helper
- [Coalesced nightly runs and stable merge queue](/quest/m1/ci/nightly-release.md) - moves `stable` queue orchestration and scheduling into Kixel Quest
