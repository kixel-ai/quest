# [S] Cut kixel-ai/quest releases over to main -> stable promotion

## Goal

Cut `kixel-ai/quest` itself onto the `main` + `stable` branch model so `main` stays a fast `gate` development branch while CLI releases (`.github/workflows/release.yml`) ship daily plus on `workflow_dispatch` from `stable` (protected by `release-gate`), preserving the post-rollback scheduled-release pause without waiting on the Rust `release-plz` library spike in `kixel-ai/rind`.

Non-goals: rolling out `stable` to downstream repositories, or shipping the reusable Rust `release-plz` publish workflow (owned by `/quest/m0/ci/shared-release-plz-publish.md`).

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ split `kixel-ai/quest`'s own `main -> stable` release cutover out of [Uniform main/stable back-sync workflow, opt-out, and preview gate](/quest/m0/ci/release-check-target.md) so this repository stops blocking on the `kixel-ai/rind` Rust `release-plz` spike (`#2198`) and isolates its own release blast radius immediately once the shared back-sync workflow and preview gate land.

- **Wire `stable` branch and queue/promotion workflows in `kixel-ai/quest`:**
  - Create `stable` from the latest released commit and configure `stable`'s `release-gate` queue via `quest-land`, adding `quest-queue/stable/candidate` to `.github/workflows/queue.yml:39` (dispatching `queue-build.yml` with the `release-gate` tier for `stable` candidates), and wiring daily `quest-sync/main-to-stable -> stable` promotion refreshes (`batch.yml` + `promote.yml`) and `quest-sync/stable-to-main -> main` back-syncs.
  - Move `.github/workflows/release.yml` onto `stable` (daily scheduled dispatcher on `main` dispatching `release.yml` on `stable`, plus manual `workflow_dispatch` on `stable`, waiting for the dispatched run's conclusion so scheduled reporting sees publish failures).
  - **Preserve post-rollback release pause (`scripts/release/github-release.ts:56,66,93`, `.github/workflows/release.yml`):** because GitHub runs schedules only on `main`, the daily dispatcher arrives on `stable` as `workflow_dispatch` rather than `schedule`. Pass an explicit `scheduled` boolean input on `release.yml`'s `workflow_dispatch` (default `false`; set `true` only by the daily dispatcher on `main`) and derive `EVENT` as `schedule` when `inputs.scheduled == true` so `Releases.status()` and `Releases.stage()` still return `paused`/`skip` after a `rollback-release.yml` yank until a maintainer runs a manual `workflow_dispatch` (`scheduled: false`).
  - Run the full Windows suite on every `stable` candidate, never selected by its diff, because [Windows then leaves `main`'s queue](/quest/m0/ci/move-windows-queue-gate-async.md), and prove it with a promotion that touches no Windows-sensitive path.
  - Ensure every Windows leg of `stable`'s `release-gate` queue that does not run through `platform.yml` installs Bun via `$/.github/actions/setup-bun` (never bare `oven-sh/setup-bun`, which restores cross-drive caches on `C:`/`D:` arm64 runners).
- **Docs & legacy cleanup:**
  - Update `CONTRIBUTING.md` and `docs/getting-started.md:149` (rollback recovery guide) so urgent-release and post-rollback commands dispatch `release.yml` on `--ref stable` instead of `--ref main`, and document the narrow merge-commit exception for `main -> stable` promotions and `stable -> main` back-syncs while keeping squash merges for ordinary PRs.
  - Verify `packages/cache`'s temporary `release` branch exception (`packages/cache/src/policy.ts`, `test/cache.test.ts`, `README.md`) — remove it here if no private repository still pushes from a `release` branch, or note the remaining downstream owner in a follow-up issue.
- **Verification:**
  - Add a unit test in `scripts/release/` proving that a daily `workflow_dispatch` with `scheduled=true` stays `paused` (and `stage` returns `skip`) after a yanked rollback release while a manual `workflow_dispatch` (`scheduled=false`) still publishes.
  - Exercise a real `quest-sync/main-to-stable -> stable` promotion and `quest-sync/stable-to-main -> main` back-sync through `quest-land` on `kixel-ai/quest` (verifying `queue.yml` triggers `quest-queue/stable/candidate`, candidate construction, pick discovery, landed parents, and `release.yml` on `stable`).
  - Run `just gate`.

## Required

- [Uniform main/stable back-sync workflow, opt-out, and preview gate](/quest/m0/ci/release-check-target.md) - shared back-sync workflow and preview freshness check must land first

## Related

- [Reusable release-plz scheduled publish workflow on stable](/quest/m0/ci/shared-release-plz-publish.md) - sibling Rust library publish workflow gated on the `rind` spike
