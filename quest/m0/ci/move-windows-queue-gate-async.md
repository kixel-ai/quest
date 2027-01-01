# [XS] Move Windows queue-build gate off main once stable release-gate is live

## Goal

Once `kixel-ai/quest`'s `stable` `release-gate` queue is live ([quest-stable-release-cutover.md](/quest/m0/ci/quest-stable-release-cutover.md)), eliminate up to 3.3h/wk of Windows CI runner burn (20.5% of all `kixel-ai/quest` CI time across 37 runs, averaging 324s / 5.4 min each) and stop 5.4-minute `windows-2022` runs from stalling `main`'s merge queue while full Windows test coverage still gates `stable` before any release ships.

Non-goals: dropping daily `windows.yml` nightly checks, dropping Windows test verification from `stable`'s `release-gate` or `install-check.ps1` from `release.yml`, or blocking [mise-windows-toolchain-cache.md](/quest/m1/mise-windows-toolchain-cache.md).

## Plan

7-day CI telemetry shows `Queue / Windows` consumed 3.3h across just 37 runs (avg 324s) — nearly matching all 402 Linux `Queue build / Build` runs combined (3.7h, avg 33s) — because `.github/workflows/queue-build.yml` runs the full uncached `windows-2022` `nightly` suite (`bun run test`, `bun run build`, `lifecycle-check.ts`) whenever any pick in a candidate touches any of 16 `WINDOWS_SENSITIVE_PATHS`. Today `release.yml` runs only `install-check.ps1` + lifecycle check (not the Windows test suite), so removing `Queue / Windows` from `main` requires `stable`'s `release-gate` queue to be live first so Windows suite passes block promotions onto `stable` before `release.yml` publishes from `stable`.

Once `quest-stable-release-cutover.md` lands and the maintainer picks the option below:

- **If moving completely async off `main` (Recommended):**
  - Remove the `select` and `windows` jobs from `.github/workflows/queue-build.yml` for `main` candidates, keeping `linux` and `build` (`Queue build / Build`) on `main`, while full Windows verification runs in daily `.github/workflows/windows.yml` and on `stable`'s `release-gate` queue ahead of `release.yml`.
  - Update `scripts/queue-build.test.ts` and `docs/merge-queue.md` / workflow comments accordingly.
- **If keeping a narrowed `main` Windows gate:**
  - Narrow `WINDOWS_SENSITIVE_PATHS` in `.github/workflows/queue-build.yml` strictly to Windows-exclusive files (`scripts/release/*.ps1`, `mise.toml`, `mise.lock`, `.github/actions/setup-mise/*`) and run targeted Windows tests instead of the entire uncached 170-file CLI suite + full bundle + lifecycle check on `main`.
- **Verification:** `just check` (including `arbitre`) and `scripts/queue-build.test.ts` pass.

## Required

- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - `stable`'s `release-gate` queue must enforce the full Windows test suite before removing `Queue / Windows` from `main` (since `release.yml` only runs `install-check.ps1`)

## Waiting

- Maintainer: Once `stable`'s `release-gate` queue enforces the Windows suite before releases, should Windows verification leave `main`'s merge queue completely or stay narrowed to Windows-exclusive paths?
  - Move completely off `main` onto daily `windows.yml` + `stable` `release-gate` (Recommended) - saves the full 3.3h/wk Windows runner time and eliminates 5.4-min `main` merge-queue stalls while `stable`'s `release-gate` still blocks Windows test regressions before release
  - Keep a narrowed `main` Windows gate for Windows-exclusive files (`*.ps1`, `mise.*`, `setup-mise/*`) running targeted tests only - preserves per-PR feedback on PowerShell/mise edits at the cost of keeping the `select` + `windows` job plumbing in `queue-build.yml`

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - puts full cross-platform verification on `stable`'s `release-gate` while keeping `main` fast
- [Adopt mise-backed Windows tasks and remote cache after rollout](/quest/m1/mise-windows-toolchain-cache.md) - accelerates remaining nightly/release Windows runs once rolled out
