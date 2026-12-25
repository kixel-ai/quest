# [S] Speed up release and install-check workflows

## Goal

Cut post-`#2448` `release.yml` wall time from ~210 s to ~95–110 s and `windows-11-arm` `install-check.yml` from ~65 s to ~25 s by folding `plan` into `build`, adding sparse checkouts to check/install jobs, and replacing PowerShell `Expand-Archive` and uncached `jdx/mise-action` on Windows with native `tar.exe` and a cached SHA-256-verified `mise` binary.

Empirical logs on `origin/main` showed `release.yml` paying a full runner boot + full-history checkout + `setup-bun` for `plan` before `build` starts, `install-check.yml` spending 43 s inside `jdx/mise-action` on `windows-11-arm` (38.4 s in PowerShell `Expand-Archive`), `scripts/release/install-check.ps1:51` also using slow `Expand-Archive`, and every `check`/`windows`/`install` matrix leg cloning the full repository when it only runs `scripts/release/*` (and `package.json` for `setup-bun`).

Non-goals: moving `release.yml` onto `stable` (owned by [release-check-target.md](/quest/m0/ci/release-check-target.md)), changing runner placement (owned by [release-checks-speed.md](/quest/m1/release-checks-speed.md)), or removing `mise` install verification.

## Plan

- **Fold `plan` into `build` and add `sparse-checkout` in `.github/workflows/release.yml` (`:46-100`, `:202-204`, `:218`, `:255-262`, `:274`, `:297-339`):**
  - Move `plan`'s `release-plan.ts` step into the top of `build` (using `fetch-depth: 0` on `build`'s checkout), expose `build`, `release`, `released`, and `version` as `build` job outputs, and gate `setup-bun` install / `Compile` / `Package` / `upload-artifact` steps on `steps.plan.outputs.build == 'true'`.
  - Add `if: needs.build.outputs.build == 'true'` to `check` (`:202-204`) and `windows` (`:260-262`) — today they have no `if:` and skip only because `build` skips, so without this guard a no-op daily run (`build=false`) would launch all five check jobs and fail in `download-artifact` looking for a missing `release-meta` artifact. Update `check`, `gate-macos`, `windows`, `publish`, and `install-check` `needs:` / `if:` / `env:` references from `needs.plan.*` to `needs.build.*` (`gate-macos` runs in parallel with `check` and `windows`, finishing in ~28 s behind their ~45–65 s runtime while cutting the entire `plan` runner boot off the critical path).
  - Add `sparse-checkout` (containing `scripts/release` and root `package.json`, verifying `$/setup-bun` reads `package.json` cleanly) to `check` (`:218`) and `windows` (`:274`).
- **Speed up Windows extraction and `mise` setup in `.github/workflows/install-check.yml` (`:38`, `:73`, `:77-84`) and `scripts/release/install-check.ps1` (`:51`):**
  - Add `sparse-checkout: scripts/release` to both `install` (`:38`) and `windows` (`:73`) checkouts in `install-check.yml`.
  - Replace uncached `jdx/mise-action` on the `windows` job (`:77-84`) with a pinned, SHA-256-verified download (`curl.exe` + native `tar.exe -xf`) cached via pinned `actions/cache@<sha>` keyed by `${{ runner.environment }}-${{ runner.os }}-${{ runner.arch }}-<drive>-<version>` (extracting the workspace drive letter just like `.github/actions/setup-bun/action.yml:20-34`, because `windows-11-arm` draws `C:` or `D:` workspaces and `actions/cache` unpacks paths outside the workspace relative to it; also fail loudly if the cached `mise.exe` is missing), putting `mise.exe` on `PATH` while keeping both `archive` and `mise` verification runs in `install-check.ps1` identical.
  - Replace `Expand-Archive` at `scripts/release/install-check.ps1:51` with native Windows `tar.exe -xf` (creating the destination directory first and checking `$LASTEXITCODE -eq 0`), after the existing SHA-256 checksum check.
- **Verification:**
  - Run `just check` (`actionlint`, `zizmor --offline .github`, `quest-check`) and `just test`.
  - Confirm `scripts/release/` tests still pass and verify a dry-run `workflow_dispatch` on `release.yml` / `install-check.yml` after landing.

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - moves `release.yml` onto `stable`
- [Release checks in about 20 minutes on our runners](/quest/m1/release-checks-speed.md) - release runner placement and timing target
- [Speed up platform.yml setup without sharding Windows](/quest/m1/platform-workflow-setup-speed.md) - sibling hosted workflow speedup
