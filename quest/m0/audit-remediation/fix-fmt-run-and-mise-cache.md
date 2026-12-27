# [M] Fix quest fmt --check, quest run recipes, mise caching boundary, and non-Cargo cache keys

## Goal

Restrict `quest fmt --check`'s detached-worktree isolation to default `treefmt` (fixing `QUEST_DEV_SHELL` forgery and `$PWD`) while passing `--check` through to custom `[fmt]`, fix `quest run` and remote `[recipes]` manifest bugs, extend `cache` in `quest.toml` to `"local" | "remote" | true | false` (defaulting `toolchain = "mise"` to `"local"`) with airtight `mise-problem.ts` sandboxing and read-only `--explain-key`, skip remote caching for `linux/armv7`, and stop hashing `~/.cargo/config.toml` into non-Cargo task cache keys (`#2769`, `#2689`, `#2807`, `#2687`).

Non-goals: adopting `[recipes]` or `toolchain = "mise"` in this repository's own `quest.toml` (tracked in [`quest-run-and-language-recipes.md`](/quest/m0/ci/quest-run-and-language-recipes.md) and [`mise-windows-toolchain-cache.md`](/quest/m0/ci/mise-windows-toolchain-cache.md)), expanding `TASK_ARCHES` in `packages/protocol/src/task-cache.ts` for `armv7`, or adding new cross-host `outputs` consumers.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit):
- ✅ Keep detached-worktree isolation only for default `treefmt` (fixing `QUEST_DEV_SHELL` forgery and `$PWD`, since `treefmt` 2 has no `--check` flag and `--fail-on-change`/`--ci` still write files) and pass `--check` straight through to custom `[fmt]` scripts without worktree copying (rejected: dropping `quest fmt --check` for default `treefmt`; isolating custom `[fmt]` without `node_modules/`/`target/`).
- ✅ Strip `hostFallback`/`package-*` hacks from `quest run`, fix remote `[recipes]` manifest parsing, and extend the existing `cache` field in `quest.toml` to `"local" | "remote" | true | false` (defaulting `toolchain = "mise"` to `"local"` and Nix to `"remote"`, so `cache = "remote"` explicitly opts a `mise` task into remote caching) while tightening `mise-problem.ts` and `--explain-key` (rejected: keeping `hostFallback`; keeping `mise` remote-cached by default; adding a separate `remote_cache` boolean key; local-only with no opt-in).

Implementation:
- **Fix `quest fmt --check` isolation (`packages/cli/src/ci/fmt.ts:21-75`, `docs/ci.md:130`, `docs/nix.md:132`, `packages/cli/test/fmt.test.ts`):**
  - When a custom `[fmt]` table is declared in `quest.toml`, skip detached-worktree copying completely and pass `--check` straight through to `[fmt]` so custom formatters keep gitignored `node_modules/`/`target/` and run their own read-only check mode.
  - Keep detached-worktree isolation only for the default `treefmt` path (which `[recipes] lint` invokes via `quest fmt --check`), and fix its two bugs: (1) only remap `QUEST_DEV_SHELL: isolated` when `inDevShell(env, top)` was already true (never forge `QUEST_DEV_SHELL` outside a dev shell, so missing `nix` still fails loudly via `requireProgram("nix")`), and (2) map `relative(top, arg) === ""` (`quest fmt --check "$PWD"`) to `isolated` instead of throwing.
  - Update `docs/ci.md:130` and `docs/nix.md:132` to document that detached worktree isolation applies to default `treefmt` while custom `[fmt]` receives `--check` directly.
- **Fix `quest run` and remote `[recipes]` (`packages/cli/src/ci/run.ts:44-68,241-277`, `packages/core/src/manifest.ts:520-532,1444-1474`, `packages/cli/src/pr/enqueue.ts:90-100`, `packages/cli/src/pr/hold.ts:724-732`, `packages/cli/test/gate-signals.test.ts`):**
  - Gate `windowsNightly` (`run.ts:241`) strictly on `process.platform === "win32"` so Linux/macOS never silently run `tier: "nightly"`.
  - Delete `hostFallback` (which forged `QUEST_DEV_SHELL: top`) and the `kixel-ai/quest`-specific `task.name.startsWith("package-")` skip (`run.ts:242-248`); fail loud when Nix is required and absent.
  - In `shellTask()` (`run.ts:44-68`), unset `CI` inside `nix develop` when `task.ci === false` (matching `test.ts:1091`), use `requireProgram("nix", env)`, and reuse `shellEnvCache` rather than running a cold `nix develop` every invocation.
  - Decouple repo-policy readers (`autoMergeOptOut`, `orchestratorDecisions` in `enqueue.ts:90-100` and `hold.ts:724-732`) from full `[recipes]` filesystem-probe expansion (or make `[recipes]` expansion purely manifest-declared), so a `[recipes]` repo whose explicit tasks declare `after = ["quest-check"]` never fails remote manifest loading and breaks auto-merge.
  - Fix Windows-only `[recipes]` platform selection (`manifest.ts:1444-1474`) and stop `selectorsValid` from invoking `readPlatforms` twice on invalid OS/arch pairs.
  - Restore the 3 `relayedByJust()` tests deleted from `packages/cli/test/gate-signals.test.ts` while `relayedByJust()` remains live in `packages/cli/src/sys/interrupt.ts:164-169`.
- **Fix `mise` caching determinism and sandboxing (`packages/core/src/manifest.ts`, `packages/cli/src/ci/test.ts:629-639,854-899`, `packages/cli/src/ci/mise.ts:90-93`, `packages/cli/src/ci/mise-problem.ts:10-53`):**
  - Extend the task `cache` field in `quest.toml` to accept `"local" | "remote" | true | false`: `toolchain = "mise"` defaults to `"local"` (local disk cache only, since host `PATH` tools remain unpinned), Nix tasks default to `"remote"` (preserving existing `cache = true` behavior), and `cache = "remote"` explicitly opts a self-contained `mise` task into shared remote caching (`cache = false` disables all caching). Update `docs/caching.md` and `docs/ci.md`.
  - Replace `mise-problem.ts`'s `/env/i` denylist with a strict allowlist of safe `[settings]` keys (blocking `idiomatic_version_file_enable_tools` and disabling idiomatic version files in `mise.ts`), and reject tool-level `postinstall` hooks and non-checksum-pinned backends (`npm:`, `cargo:`, `pipx:`).
  - Do not execute `mise install --locked` during `--explain-key` (`test.ts:559,629-630`), and serialize `mise install --locked` behind a cross-process lock on `MISE_DATA_DIR`.
- **Supersede decision record (`docs/decisions/2026-12-27-quest-run-and-mise-cache.md`, `docs/decisions/2026-12-25-fleet-ci-and-quest-run.md`):**
  - Record a new dated decision file `docs/decisions/2026-12-27-quest-run-and-mise-cache.md` superseding the non-Nix Unix `hostFallback` and default-remote `mise` cache clauses of `docs/decisions/2026-12-25-fleet-ci-and-quest-run.md`, updating only the old file's `Status:` (`Partly superseded`) and `Superseded by:` header per `/quest/README.md`.
- **Stop hashing `~/.cargo/config.toml` into non-Cargo tasks and keep `linux/armv7` local-only (`packages/cli/src/ci/test.ts:870-871,889`, `packages/cli/src/ci/task-cache-remote.ts:482-490,504`, `packages/cli/test/cache-serve.test.ts:129-133`):**
  - Only read/hash `cargoConfigs()` for tasks that actually use Cargo (`workspace === "cargo"` or Cargo-declared inputs), so non-allowlisted host `rustflags` (such as `-fuse-ld=mold`) or `include` directives in `~/.cargo/config.toml` never inject absolute checkout paths into JS/Biome/docs/mise cache keys; remove `#2807`'s test-only `CARGO_HOME` workaround once fixed.
  - Skip remote task-cache lookup and upload when `target === "linux/armv7"` (keeping its safe local `armv7-linux` key in `test.ts:889`), since `packages/protocol/src/task-cache.ts:12` only accepts `x86_64` and `aarch64` and today's `remoteTaskCache` misfiles `linux/armv7` passes under `linux/aarch64`.
- **Verification:**
  - Unit tests covering default `treefmt` `--check` isolation without `QUEST_DEV_SHELL` forgery + `$PWD` mapping, custom `[fmt]` `--check` pass-through, `quest run` Linux nightly refusal and `nix` fail-loud, remote `[recipes]` manifest policy reads with `after = ["quest-check"]`, Windows-only `[recipes]`, restored `relayedByJust()` tests, `cache = "local" | "remote"` defaults and opt-in + `mise-problem.ts` allowlist + read-only `--explain-key`, non-Cargo tasks ignoring host `~/.cargo/config.toml`, and `linux/armv7` skipping remote cache.
  - Run `just check` and `just test`.

## Related

- [Adopt quest run and built-in language recipes in this repository](/quest/m0/ci/quest-run-and-language-recipes.md) - downstream adoption after binary rollout
- [Adopt mise-backed Windows tasks and remote cache after rollout](/quest/m0/ci/mise-windows-toolchain-cache.md) - uses `cache = "remote"` on adopted `mise` Windows tasks
