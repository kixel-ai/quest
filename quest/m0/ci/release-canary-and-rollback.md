# [M] Two-stage CLI canary releases and one-command release rollback

## Goal

Reduce the blast radius of bad `quest` CLI releases by splitting `.github/workflows/release.yml` into a two-stage canary pipeline (publish verified GitHub prerelease → soak ~24h across Nix `main`-tracking hosts and standalone canary hosts running `quest upgrade --prerelease` → automatically promote to `latest` via `.github/workflows/promote-release.yml` on a daily schedule or manual dispatch) and adding a one-command `.github/workflows/rollback-release.yml` workflow that flips `latest` back to the prior good release tag and marks the broken tag as yanked so neither `quest upgrade --prerelease` nor `promote-release.yml` ever installs or re-promotes it.

Non-goals: provisioning per-host canary upgrade timers here (owned by `kixel-ai/dotfiles`), deleting or mutating published Git tags or release assets on rollback, or blocking `quest/m0/ci/release-check-target.md`'s future move of `release.yml` onto `stable`.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit):

- ✅ Adopt two-stage canary releases (`release.yml` publishes verified `--prerelease`, standalone canary hosts via `quest upgrade --prerelease` and `main`-tracking fleet hosts soak ~24h, `promote-release.yml` promotes automatically on a daily schedule or via manual dispatch) plus `rollback-release.yml` to flip `latest` back to the prior good tag and yank the broken release (rejected: single-step `latest` releases with rollback only; manual-only promotion that stalls `latest`; deferring release blast-radius protection until `stable` lands).

### 1. Publish verified prereleases in `.github/workflows/release.yml`

- Update `publish` in `.github/workflows/release.yml:321-351` to pass `--prerelease` (and omit `--latest`) to `gh release create`, keeping every existing 5-platform archive build, `SHA256SUMS`, `quest-installer.sh`, `check`, `gate-macos`, `windows`, and `install-check` gate intact.
- Update `build`'s release-range calculation (`.github/workflows/release.yml:87-95` and `scripts/release/release-plan.ts`) to compare `main` against the newest non-draft `vX.Y.Z` release tag (including prereleases, not only `/releases/latest`) so consecutive daily canary builds advance semver cleanly without colliding on an already-tagged prerelease version.
- Ensure `scripts/release/installer.sh` and `install-check.yml` verify the exact staged prerelease tag cleanly.

### 2. Support `--prerelease` and yanked-release filtering in `quest upgrade` (`packages/cli/src/commands/upgrade.ts`, `packages/cli/src/sys/upgrade.ts`)

- Define a shared machine-checked yanked marker for rolled-back releases: GitHub Release title prefixed with `[yanked] ` (e.g., `[yanked] v0.39.44`) AND body line `Rolled-back: true` alongside `prerelease: true`.
- Add `--prerelease` (conflicting with `--version <tag>`) to `quest upgrade`: resolves the newest non-draft `vX.Y.Z` release (prerelease or latest) via GitHub's `/repos/kixel-ai/quest/releases?per_page=20` API while **skipping any release carrying the `[yanked]` title prefix or `Rolled-back: true` marker**, and keeps default `quest upgrade` pinned strictly to `/releases/latest` (preserving `SHA256SUMS` verification and `--check` downgrade reporting).
- Update `docs/getting-started.md`, `llms.txt`, and `CONTRIBUTING.md` to document canary upgrades (for standalone Linux/macOS/Windows installs, alongside Nix fleet hosts tracking `main` per [2026-12-13-host-installed-cli.md](/docs/decisions/2026-12-13-host-installed-cli.md)), automated 24h promotion, manual urgent promotion, and rollback.

### 3. Automated post-soak promotion & one-command rollback workflows (`.github/workflows/promote-release.yml`, `rollback-release.yml`)

- **`.github/workflows/promote-release.yml`** (`schedule` daily at `05:45 UTC` — right before `release.yml`'s `06:17 UTC` cut — plus `workflow_dispatch` with optional `tag` and `allow_red_suites` inputs, minimal `permissions: { contents: write }`, `concurrency` group `release-promote`):
  - On scheduled runs (when `tag` is empty): **halt automatic promotion whenever any yanked release (`[yanked]` / `Rolled-back: true`) is newer than the current `latest` release** (so rolling back `v0.5.10` to `v0.5.9` never lets a subsequent broken `v0.5.11` prerelease auto-promote the next morning; scheduled promotion resumes automatically once a maintainer manually dispatches `promote-release.yml` for a fixed tag newer than the yanked release). Otherwise, find the newest non-draft `vX.Y.Z` prerelease that (a) is **not** marked yanked (`[yanked]` / `Rolled-back: true`), (b) is newer than the current `latest` release, (c) was published `>= 20 hours` ago (guaranteeing a full daily soak across `main`-tracking Nix fleet hosts and standalone canary hosts without stalling `latest` on manual clicks), (d) has a passing `install-check` run, and (e) has zero open `quest/*/red/*.md` suites on `main`. Promote it via `gh release edit "$TAG" --prerelease=false --latest`; exit 0 cleanly when nothing is eligible or promotion is paused after a rollback.
  - On `workflow_dispatch` with explicit `tag`: refuse any release marked yanked (`[yanked]` / `Rolled-back: true`) or lacking passing `install-check`, then promote via `gh release edit "$TAG" --prerelease=false --latest` for urgent fixes or to resume after a rollback.
- **`.github/workflows/rollback-release.yml`** (`workflow_dispatch` with `bad_tag` and optional `target_tag` defaulting to the greatest prior non-draft, non-prerelease, non-yanked `vX.Y.Z` tag below `bad_tag`): validates `target_tag` has all expected platform archives and `SHA256SUMS`, marks `bad_tag` as yanked (`gh release edit "$BAD_TAG" --prerelease --title "[yanked] $BAD_TAG"` and prepending `Rolled-back: true` to its body while leaving its Git tag and assets intact for auditability), and promotes `target_tag` with `gh release edit "$TARGET" --prerelease=false --latest` so `quest upgrade`, `quest upgrade --prerelease`, and `quest-installer.sh` all avoid `bad_tag` immediately.

### Verification

- Unit tests in `packages/cli/test/upgrade.test.ts` (default `latest` ignores prereleases; `--prerelease` picks newest non-draft un-yanked prerelease and skips `[yanked]` / `Rolled-back: true` releases; `--prerelease` + `--version` exits 2; `--check` reports upgrades/downgrades) and `scripts/release/release-plan.test.ts` (range planning against prerelease tags and promote/rollback candidate selection logic, confirming a yanked release is refused by both `--prerelease` and `promote-release.yml`, and confirming scheduled promotion pauses while any yanked release is newer than `latest` and resumes once a fixed release newer than the yanked tag is manually promoted).
- Validate both new workflows with `arbitre` (`just gate`), and verify `scripts/docs.test.ts` (`llms.txt` CLI flag sync).

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - orthogonal branch-level release gate; `release.yml`'s canary/rollback stages work identically on `main` or `stable`
- [Automated bisect and draft revert PRs for red nightly suites](/quest/m0/ci/red-nightly-bisect-and-revert.md) - companion blast-radius containment for `main` landings
