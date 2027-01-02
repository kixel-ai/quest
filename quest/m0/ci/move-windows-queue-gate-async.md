# [XS] Move Windows queue-build gate off main once stable release-gate is live

## Goal

Once `kixel-ai/quest`'s `stable` `release-gate` queue is live ([quest-stable-release-cutover.md](/quest/m0/ci/quest-stable-release-cutover.md)), eliminate up to 3.3h/wk of Windows CI runner burn (20.5% of all `kixel-ai/quest` CI time across 37 runs, averaging 324s / 5.4 min each) and stop 5.4-minute `windows-2022` runs from stalling `main`'s merge queue while full Windows test coverage still gates `stable` before any release ships.

Non-goals: dropping daily `windows.yml` nightly checks, dropping Windows test verification from `stable`'s `release-gate` or `install-check.ps1` from `release.yml`, or blocking [mise-windows-toolchain-cache.md](/quest/m1/mise-windows-toolchain-cache.md).

## Plan

Decided 2027-01-01 (maintainer, `/quest-run`): ✅ move Windows verification completely off `main`'s merge queue onto daily `windows.yml` and `stable`'s `release-gate` once that queue is live (rejected: keeping a narrowed `main` gate for Windows-exclusive files).

7-day CI telemetry shows `Queue / Windows` consumed 3.3h across just 37 runs (avg 324s) — nearly matching all 402 Linux `Queue build / Build` runs combined (3.7h, avg 33s) — because `.github/workflows/queue-build.yml` runs the full uncached `windows-2022` `nightly` suite (`bun run test`, `bun run build`, `lifecycle-check.ts`) whenever any pick in a candidate touches any of 16 `WINDOWS_SENSITIVE_PATHS`. Today `release.yml` runs only `install-check.ps1` + lifecycle check (not the Windows test suite), so removing `Queue / Windows` from `main` requires `stable`'s `release-gate` queue to be live first so Windows suite passes block promotions onto `stable` before `release.yml` publishes from `stable`.

Once `quest-stable-release-cutover.md` lands, first confirm that every `stable` candidate runs the full Windows suite whatever its diff; if not, stop and fix that there. Then:

- **Move completely off `main`:**
  - Remove the `select` and `windows` jobs from `.github/workflows/queue-build.yml` for `main` candidates, keeping `linux` and `build` (`Queue build / Build`) on `main`, while full Windows verification runs in daily `.github/workflows/windows.yml` and on `stable`'s `release-gate` queue ahead of `release.yml`.
  - Update `scripts/queue-build.test.ts` and `docs/windows.md` / workflow comments accordingly.
- **Verification:** `just check` (including `arbitre`) and `scripts/queue-build.test.ts` pass.

## Required

- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - `stable`'s `release-gate` queue must enforce the full Windows test suite before removing `Queue / Windows` from `main` (since `release.yml` only runs `install-check.ps1`)

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - puts full cross-platform verification on `stable`'s `release-gate` while keeping `main` fast
- [Adopt mise-backed Windows tasks and remote cache after rollout](/quest/m1/mise-windows-toolchain-cache.md) - accelerates remaining nightly/release Windows runs once rolled out
