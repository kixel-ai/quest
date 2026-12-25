# [S] Speed up platform.yml setup without sharding Windows

## Goal

Cut hosted setup overhead in reusable `.github/workflows/platform.yml` by ~40–60 s per run by skipping duplicate self-checkout when the caller is `kixel-ai/quest` at the same commit, caching Bun's download cache, and replacing Windows `bun run compile` with a lightweight shim, while keeping caller compatibility and leaving `windows.yml` unsharded.

Non-goals: sharding `windows.yml` or adding `--shard` to `scripts/test.ts`, changing runner placement (owned by [release-checks-speed.md](/quest/m1/release-checks-speed.md)), or changing `platform.yml`'s input/output contract for external callers.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ optimize `.github/workflows/platform.yml` setup only and keep `windows.yml` unsharded per [release-checks-speed.md](/quest/m1/release-checks-speed.md)'s 10-minute sharding bar (rejected: amending `release-checks-speed.md` to 4-way shard `windows.yml` via `scripts/test.ts --shard`; dropping `platform.yml` setup speedups).

Implementation (`.github/workflows/platform.yml:175-239` and matching `linux` batch job at `:338-395`):

- **Skip duplicate `Check out quest` when testing `quest` at the same commit (`:184-191`, `:345-351`):**
  - When `github.repository == job.workflow_repository && (inputs.head || github.sha) == job.workflow_sha`, skip the second checkout into `quest/` and point `$/setup-bun`, `scripts/nightly/batch.ts`, and `Build quest` at `repo/` instead.
  - Keep the separate `quest/` checkout unchanged for all external callers and any run whose tested SHA differs from `job.workflow_sha`. Verify `repo/` stays git-clean for `quest test --base` (`node_modules/` is gitignored).
- **Cache Bun's package download cache before `bun install` (`:225-228`, `:381-383`):**
  - Add a pinned `actions/cache@<sha>` step caching `~/.bun/install/cache` (on Windows `%USERPROFILE%\.bun\install\cache`), keyed on `${{ runner.environment }}-${{ runner.os }}-${{ runner.arch }}-<drive>-<bun.lock-hash>` with a matching drive-qualified restore prefix (matching `.github/actions/setup-bun/action.yml:20-34` so `C:` and `D:` Windows ARM/hosted workspaces never restore into the wrong relative path), saving ~18 s on hosted Windows runs.
- **Replace Windows `bun run compile` with a shim (`:228-239`):**
  - On Windows (`RUNNER_OS == Windows`), drop `bun run compile` (which spends ~15–20 s compiling a standalone `quest.exe` just to invoke `quest test`) and write both `quest.cmd` (for `cmd`/PowerShell) and a POSIX `quest` script (for Git Bash) into `$RUNNER_TEMP/quest-bin` invoking `bun --no-env-file --config="<quest>/packages/cli/bunfig.toml" "<quest>/packages/cli/src/bin.ts" "$@"`, adding `$RUNNER_TEMP/quest-bin` to `GITHUB_PATH` (matching Linux/macOS behavior).
  - Verify `quest.toml`'s `windows-test` (`bun run test && bun run build && bun scripts/release/lifecycle-check.ts dist/quest.js dev`) still runs cleanly with `quest` resolved through the shim.
- **Verification:**
  - Run `just check` (`actionlint`, `zizmor --offline .github`, `quest-check`) and `just test`.
  - Verify a live `workflow_dispatch` run of `windows.yml` after landing confirms the skipped checkout, cache hit, and Windows shim resolution.

## Related

- [Release checks in about 20 minutes on our runners](/quest/m1/release-checks-speed.md) - settled 10-minute Windows sharding bar and runner placement
- [Speed up release and install-check workflows](/quest/m1/release-workflow-speed.md) - sibling hosted workflow speedup
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - wires `windows.yml` promotion refresh
