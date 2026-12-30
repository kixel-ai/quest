# [S] One-command CLI release rollback

## Goal

Reduce the blast radius of a bad `quest` CLI release without duplicating `main -> stable` promotion gating by adding a one-command `.github/workflows/rollback-release.yml` workflow that flips GitHub's `latest` release back to the prior good `vX.Y.Z` tag and marks the broken tag as yanked, plus a scheduled-release pause guard in `.github/workflows/release.yml` so the next daily scheduled cut does not immediately re-publish broken code until a maintainer cuts a fix release.

Non-goals: adding a two-stage GitHub-prerelease canary pipeline, `quest upgrade --prerelease`, or `promote-release.yml` (`main`-tracking Nix fleet hosts already soak `main`, and `main -> stable` in [release-check-target.md](/quest/m0/ci/release-check-target.md) serves as the real promotion gate); deleting or mutating published Git tags or release assets on rollback.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after 24h audit of `v0.39.43..HEAD`, amending [#2953](https://github.com/kixel-ai/quest/pull/2953)):

- ✅ Trim the earlier two-stage prerelease canary + rollback plan down to an `[S]` one-command `rollback-release.yml` plus a scheduled-release yank pause in `release.yml`, letting `main`-tracking Nix fleet hosts and `main -> stable` fulfill [VISION.md](/VISION.md)'s canary soak and promotion gate (rejected: shipping a 3-workflow GitHub-prerelease soak state machine and `quest upgrade --prerelease` ahead of `stable`; dropping rollback completely until `stable` lands).

### 1. One-command rollback workflow (`.github/workflows/rollback-release.yml`)

- Add `.github/workflows/rollback-release.yml` (`workflow_dispatch`, minimal `permissions: { contents: write }`, own `concurrency` group `release-rollback` with `cancel-in-progress: false` so a rollback executes immediately without queuing behind or being displaced by an in-flight `release.yml` run, letting `release.yml`'s publish-time yank recheck abort any concurrent scheduled cut) with inputs:
  - `bad_tag` (required, validated against `^v[0-9]+\.[0-9]+\.[0-9]+$`), and
  - `target_tag` (optional; used only when explicitly given or when `bad_tag` is the current `latest` release, defaulting to the greatest prior non-draft, non-prerelease, non-yanked `vX.Y.Z` GitHub release strictly below `bad_tag`).
- Define a shared machine-checked yanked marker for rolled-back releases: GitHub Release title prefixed with `[yanked] ` (e.g., `[yanked] v0.39.44`) AND body line `Rolled-back: true` alongside `prerelease: true` (leaving the Git tag and published assets intact for auditability; `scripts/release/release-plan.ts:56-62` already bumps from the greatest `v*` Git tag so subsequent releases never collide).
- Mark `bad_tag` as yanked (`gh release edit "$BAD_TAG" --prerelease --title "[yanked] $BAD_TAG"` and prepending `Rolled-back: true` to its body if absent).
- **Move `latest` only when needed:** if `bad_tag` is the current `latest` release or `target_tag` was explicitly passed, first validate that `target_tag` exists as a non-draft, non-yanked release with all expected platform archives (`quest-*.tar.gz`, `quest-*.zip`), `quest-installer.sh`, and `SHA256SUMS` before mutating anything, then promote it (`gh release edit "$TARGET" --prerelease=false --latest`) so `quest upgrade` and `quest-installer.sh` serve `target_tag` immediately. If `bad_tag` is *not* the current `latest` (e.g., a newer fixed release is already `latest`) and `target_tag` is omitted, only mark `bad_tag` yanked without downgrading `latest` or pausing scheduled releases.

### 2. Scheduled-release pause after rollback (`.github/workflows/release.yml`, `scripts/release/release-plan.ts`)

- On `schedule` runs of `.github/workflows/release.yml`, check via GitHub Releases API both at `build` planning time and again in `publish` immediately before `gh release create` whether any yanked release (`[yanked] ` title prefix or `Rolled-back: true` body line) has a semver tag strictly greater than the current `latest` release:
  - If so, exit `0` cleanly without publishing so neither an in-progress scheduled run nor tomorrow's `06:17 UTC` scheduled cut can auto-republish the unfixed regression on `main`.
  - Manual `workflow_dispatch` runs of `release.yml` remain allowed so a maintainer can cut the fixed release (whose `latest` tag is then greater than the yanked tag, automatically resuming daily scheduled cuts).
- Update `docs/getting-started.md` and `CONTRIBUTING.md` to document `rollback-release.yml` and how to resume scheduled releases after a rollback.

### Verification

- Unit tests in `scripts/release/release-plan.test.ts` covering rollback candidate selection (`bad_tag === latest` rolls back to greatest prior non-yanked release; `bad_tag !== latest` with empty `target_tag` only yanks `bad_tag` without moving `latest`; explicit `target_tag` moves `latest` after asset validation; missing assets or yanked targets are rejected) and scheduled-release pause/resume logic around a yanked tag newer than `latest` (including publish-time recheck).
- Validate `.github/workflows/rollback-release.yml` and `.github/workflows/release.yml` with `arbitre` (`just gate`), and verify `scripts/docs.test.ts`.

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - branch-level promotion gate that serves as the real canary boundary
- [Automated bisect and draft revert PRs for red nightly suites](/quest/m0/ci/red-nightly-bisect-and-revert.md) - companion blast-radius containment for `main` landings
