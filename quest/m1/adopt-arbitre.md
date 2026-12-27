# [S] Add arbitre to mkFlake and replace actionlint + zizmor in quest

## Goal

Package [`jdx/arbitre`](https://github.com/jdx/arbitre) (`v3.2.0`+) in `nix/` and expose it in `quest.lib.mkFlake`'s `.github/` lint toolset alongside `actionlint` and `zizmor`, then switch `quest`'s own workflow lint task from `actionlint` + `zizmor --offline .github` to `arbitre`, resolve the 10 findings `arbitre`'s default profile surfaces on `.github/workflows/`, and delete `.github/actionlint.yaml`.

Non-goals: removing `pkgs.actionlint` or `pkgs.zizmor` from `mkFlake` yet (so downstream repositories can migrate incrementally without breaking existing tasks), editing downstream repositories, or adopting `arbitre run` / `arbitre update` in CI workflows.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` after empirical Mise/jdx spike):

- ✅ Add `arbitre` to `mkFlake` alongside `actionlint` + `zizmor` and switch `quest.toml` to `arbitre` (rejected: packaging `arbitre` for `quest` only without exposing it in `mkFlake`; pinning `arbitre` in `mise.toml` instead of Nix, which would require `mise` on Linux CI/agent hosts). This is a targeted exception to the `mkFlake` freeze in [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md) because `arbitre` replaces both `actionlint` and `zizmor` in one faster binary (0.11s vs 0.24s on `quest`, 166 rules, `# zizmor: ignore[...]` compatible, natively understands `job.workflow_repository`, `job.workflow_sha`, `uses: $/...`, and custom `[self-hosted, ...]` labels).

Implementation:

- **Record the targeted `mkFlake` exception (`docs/decisions/`):**
  - Add a short dated decision record (`docs/decisions/YYYY-MM-DD-arbitre-in-mkflake.md`) documenting this single-package lint exception to the [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md) `mkFlake` freeze so later reviews do not revert it.
- **Package `arbitre` (`nix/arbitre.nix`):**
  - Since `nixpkgs` does not package `arbitre` yet, add a `stdenvNoCC.mkDerivation` fetching the pinned `jdx/arbitre` (`v3.2.0`+) release tarballs for `x86_64-linux` (`linux_amd64`), `aarch64-linux` (`linux_arm64`), and `aarch64-darwin` (`darwin_arm64`) with verified SRI hashes from `arbitre_<ver>_checksums.txt`, installing `bin/arbitre`. Leave a short comment to switch to `pkgs.arbitre` once `nixpkgs` packages it.
- **Wire into `mkFlake` (`nix/mk-flake.nix`, `nix/checks/mk-flake.nix`, `quest.toml`, `docs/nix.md`):**
  - Add `arbitre` to `lintPackages` under `lib.optionals hasGithub` alongside `pkgs.actionlint` and `pkgs.zizmor` (and allow `shell.packages` override by package name like every other preset).
  - Assert `arbitre` is present in `devShells.lint` and runs `arbitre --version` inside `nix/checks/mk-flake.nix`, and add `nix/arbitre.nix` to `[tests.package-mk-flake]` `paths` in `quest.toml` so bumps to `nix/arbitre.nix` invalidate its cache digest.
  - Update [docs/nix.md](/docs/nix.md) to note `arbitre` alongside `actionlint` and `zizmor` in `devShells.default` / `devShells.lint`.
- **Update shipped CI context (`packages/cli/assets/context/ci.md`):**
  - Update `packages/cli/assets/context/ci.md:4` from `Lint with actionlint and zizmor --offline .github` to `Run the repository's workflow lint task` so agents do not run bare `actionlint` against deleted workarounds here while staying accurate for downstream repositories still on `actionlint` + `zizmor` (note: shipped context edit requires maintainer review sign-off).
- **Switch `quest` to `arbitre` (`quest.toml`, `.github/`):**
  - Replace `[tests.actionlint]` in `quest.toml` with `[tests.arbitre]` (keeping `tags = ["check"]`, `dev_shell = "lint"`, `tier = "gate"`, `phase = "fast"`, `paths = [".github/"]`, `run = "arbitre --no-hints"`). Verify no workflow, test, or doc references `tests.actionlint`.
  - Delete `.github/actionlint.yaml` (all 34 lines were workarounds for `actionlint 1.7.12` lacking `job.workflow_repository`, `job.workflow_sha`, `uses: $/...`, and self-hosted runner labels; `arbitre` passes cleanly without it).
  - Resolve the 10 findings `arbitre` default profile reports on `.github/workflows/`:
    - `.github/workflows/release.yml` (`pipeline-without-pipefail`): add `set -o pipefail` (or `shell: bash`) on the `gh api --paginate` pipeline.
    - `.github/workflows/batch.yml` (`select`, `cancel`) and `.github/workflows/promote.yml` (`prepare`, `publish`, `cancel`) (`missing-timeout`): add explicit `timeout-minutes` to each job.
    - `.github/workflows/queue.yml` and `.github/workflows/alert.yml` (`concurrency-limits`): add `# arbitre ignore=concurrency-limits` with rationale rather than a `concurrency:` group (`queue.yml` explicitly documents why candidates on one ref cannot use a concurrency group, and `alert.yml` must never drop queued alerts when multiple `main` workflows fail close together).
    - `.github/workflows/gate-macos.yml` and `.github/workflows/install-check.yml` (`concurrency-limits`): either add `# arbitre ignore=concurrency-limits` (since `release.yml` already serializes releases) or use a callee-specific group name that cannot match `release.yml`'s `release-${{ github.ref }}` (never `${{ github.workflow }}`, which resolves to the caller's `Release` and deadlocks case-insensitively with `release.yml`).
  - Keep existing `# zizmor: ignore[...]` comments (which `arbitre` honors natively) and leave `./.github/workflows/...` calls untouched (avoiding breaking `scripts/nightly/batch.test.ts:467`, which asserts `./.github/workflows/batch.yml` in `windows.yml`).
- **Verification:**
  - Run `just check`, `just test`, and `nix build --no-link .#checks.$(nix config show system).mk-flake`.
  - Verify `arbitre --no-hints` exits 0 with 0 findings on `.github/`.

## Related

- [Re-evaluate Mise and jdix as a Nix / Dependabot / dotfiles replacement](/quest/m2/reevaluate-mise-and-jdix.md) - sibling quest tracking the remaining Mise/jdix tracks from the same spike
