# [S] Default quest releases to patch bumps with explicit minor/major dispatch

## Goal

Make automated `quest` releases cut patch versions (`0.X.(Z+1)`) by default so downstream tools auto-update across releases, reserving minor (`0.(X+1).0`) and major (`(X+1).0.0`) bumps for explicit `workflow_dispatch` cuts while keeping `scripts/release-plan.sh` and `.github/workflows/release.yml` in this repository.

Non-goals: moving `quest` onto `release-plz` or `rust2-release`, cutting `1.0.0` in this quest, or changing shared `assets/context/pr.md` or `AGENTS.md`.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan`):

- ✅ **Patch-by-default in `quest` only:** stop inferring minor bumps from `!:` conventional commit subjects in `scripts/release-plan.sh`, keeping the existing `release-plan.sh` + `release.yml` pipeline (rejected: narrowing `!:` commit rules while keeping automatic minor bumps; generalizing `rust2-release` to Cargo-less GitHub-Release binaries; dropping).
- ✅ **Explicit `workflow_dispatch` input `bump` (`patch` | `minor` | `major`, default `patch`):** scheduled runs and plain dispatches cut `0.X.(Z+1)`; `gh workflow run release.yml --ref main -f bump=minor` (or `major`, and `--ref stable` after the `stable` cutover) cuts `0.(X+1).0` or `(X+1).0.0` (rejected: committed version floor in `package.json` or a `VERSION` file).
- ✅ **Fail loud when `bump` is `minor` or `major` on `main` with no unreleased shipping changes (`ships=false`):** fail the `plan` job instead of silently building without publishing or cutting a duplicate empty release (rejected: publish anyway; silent build-only skip).
- ✅ **Update `CONTRIBUTING.md` only:** update `CONTRIBUTING.md`'s `## Releases` section to document patch-by-default releases and `-f bump=minor|major`, leaving shared `assets/context/pr.md` (relied on by Rust repos) and `AGENTS.md` unchanged (rejected: also editing `AGENTS.md`).

Implementation notes:

- Update `scripts/release-plan.sh` `next <released-tag-or-empty> <head> [patch|minor|major]` (defaulting the optional third argument to `patch`, rejecting unknown values with exit 2): drop the `git log ... | grep -E '^[A-Za-z]+(\([^)]*\))?!:'` scan and compute `patch` (`major.minor.(patch+1)`), `minor` (`major.(minor+1).0`), or `major` (`(major+1).0.0`) from the greatest `vX.Y.Z` tag.
- Add `workflow_dispatch.inputs.bump` (`type: choice`, `default: patch`, options `patch`, `minor`, `major`) to `.github/workflows/release.yml`, pass `${BUMP:-patch}` to `scripts/release-plan.sh next`, fail the `plan` job when running on the release branch (`refs/heads/main`) with `bump != patch` and `ships != true`, and update the workflow header comment so it notes that a failed `minor`/`major` dispatch must be re-dispatched with the same `-f bump=` before the next scheduled patch run.
- Update `scripts/release-plan.test.sh` to cover `!:` commits staying on patch, explicit `patch` / `minor` / `major` bumps across `0.x`, `1.x`, unpublished tags, and empty history, and nonzero exit on invalid bump arguments.
- Update `CONTRIBUTING.md` `## Releases` (this quest explicitly authorizes editing `CONTRIBUTING.md`) to state that `!:` commit subjects are informational and no longer bump the version, releases default to patch bumps, breaking cuts use `gh workflow run release.yml --ref main -f bump=minor` (or `major`), and a failed `minor`/`major` dispatch must be re-dispatched with the same `-f bump=` before the next scheduled run.

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - moves `release.yml` onto `stable`; the `bump` `workflow_dispatch` input carries over and the release-branch guard moves from `refs/heads/main` to `refs/heads/stable` with the existing branch check
