# [S] Fix mise caching boundary, non-Cargo cache keys, and armv7 remote cache skip

## Goal

Extend `cache` in `quest.toml` to `"local" | "remote" | true | false` (defaulting `toolchain = "mise"` to `"local"` and Nix to `"remote"`) with airtight `mise-problem.ts` sandboxing and read-only `--explain-key`, skip remote caching for `linux/armv7`, and stop hashing `~/.cargo/config.toml` into non-Cargo task cache keys (`#2689`, `#2807`, `#2687`).

Non-goals: reverting `#2769` (`quest run`, `[recipes]`, and `quest fmt --check` worktree copying — owned by [revert-quest-run-and-recipes.md](/quest/m0/audit-remediation/revert-quest-run-and-recipes.md)), adopting `toolchain = "mise"` in this repository's own `quest.toml` (tracked in [mise-windows-toolchain-cache.md](/quest/m0/ci/mise-windows-toolchain-cache.md)), or expanding `TASK_ARCHES` in `packages/protocol/src/task-cache.ts` for `armv7`.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit, narrowed by [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)):

- ✅ Extend the existing `cache` field in `quest.toml` to `"local" | "remote" | true | false` (defaulting `toolchain = "mise"` to `"local"` and Nix to `"remote"`, so `cache = "remote"` explicitly opts a self-contained `mise` task into remote caching) while tightening `mise-problem.ts` and `--explain-key` (rejected: keeping `mise` remote-cached by default; adding a separate `remote_cache` boolean key; local-only with no opt-in).

Implementation:

- **Fix `mise` caching determinism and sandboxing (`packages/core/src/manifest.ts`, `packages/cli/src/ci/test.ts:629-639,854-899`, `packages/cli/src/ci/mise.ts:90-93`, `packages/cli/src/ci/mise-problem.ts:10-53`):**
  - Extend the task `cache` field in `quest.toml` to accept `"local" | "remote" | true | false`: `toolchain = "mise"` defaults to `"local"` (local disk cache only, since host `PATH` tools remain unpinned), Nix tasks default to `"remote"` (preserving existing `cache = true` behavior), and `cache = "remote"` explicitly opts a self-contained `mise` task into shared remote caching (`cache = false` disables all caching). Update `docs/caching.md` and `docs/ci.md`.
  - Replace `mise-problem.ts`'s `/env/i` denylist with a strict allowlist of safe `[settings]` keys (blocking `idiomatic_version_file_enable_tools` and disabling idiomatic version files in `mise.ts`), and reject tool-level `postinstall` hooks and non-checksum-pinned backends (`npm:`, `cargo:`, `pipx:`).
  - Do not execute `mise install --locked` during `--explain-key` (`test.ts:559,629-630`), and serialize `mise install --locked` behind a cross-process lock on `MISE_DATA_DIR`.
- **Stop hashing `~/.cargo/config.toml` into non-Cargo tasks and keep `linux/armv7` local-only (`packages/cli/src/ci/test.ts:870-871,889`, `packages/cli/src/ci/task-cache-remote.ts:482-490,504`, `packages/cli/test/cache-serve.test.ts:129-133`):**
  - Only read/hash `cargoConfigs()` for tasks that actually use Cargo (`workspace === "cargo"` or Cargo-declared inputs), so non-allowlisted host `rustflags` (such as `-fuse-ld=mold`) or `include` directives in `~/.cargo/config.toml` never inject absolute checkout paths into JS/Biome/docs/mise cache keys; remove `#2807`'s test-only `CARGO_HOME` workaround once fixed.
  - Skip remote task-cache lookup and upload when `target === "linux/armv7"` (keeping its safe local `armv7-linux` key in `test.ts:889`), since `packages/protocol/src/task-cache.ts:12` only accepts `x86_64` and `aarch64` and today's `remoteTaskCache` misfiles `linux/armv7` passes under `linux/aarch64`.
- **Verification:**
  - Unit tests covering `cache = "local" | "remote"` defaults and opt-in, `mise-problem.ts` allowlist and read-only `--explain-key`, non-Cargo tasks ignoring host `~/.cargo/config.toml`, and `linux/armv7` skipping remote cache.
  - Run `just check` and `just test`.

## Related

- [Revert quest run, built-in recipes, and quest fmt --check worktree copying](/quest/m0/audit-remediation/revert-quest-run-and-recipes.md) - reverts `#2769` separately
- [Adopt mise-backed Windows tasks and remote cache after rollout](/quest/m0/ci/mise-windows-toolchain-cache.md) - uses `cache = "remote"` on adopted `mise` Windows tasks
