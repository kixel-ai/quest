# [L] Replace just with quest run and built-in language recipes in quest.toml

## Goal

Eliminate `justfile` duplication and `invalidate_all = ["justfile"]` cache busting by making `quest.toml` the single task manifest for both CI and interactive development:

- **`quest run [task] [args...]`:** add a top-level task runner command that lists all available `[tasks.*]`, `[tests.*]`, `[setup.*]`, and built-in shorthands when called with no arguments (like `just --list`), and runs any named task with forwarded positional/flag arguments (`--` passthrough supported). Keep `quest check`, `quest gate`, `quest test`, `quest start`, and `quest status` collision-free for quest-log and CI commands.
- **Interactive and utility tasks (`[tasks.<name>]`):** support `[tasks.<name>]` tables in `quest.toml` (and included sub-manifests, namespaced as `<prefix>:<name>` or `<prefix> <name>` when included with a prefix) with `run`, `desc`, `after`, `dev_shell`, `nix`, `os`/`arch`/`platforms`, `environment`, `pass`, and `interactive = true` (default for `[tasks.*]`, skipping `quest gate`, task caching, and line prefixing so TTY prompts, dev servers, and demos work natively on Linux, macOS, and Windows). Editing a `[tasks.*]` entry invalidates zero `[tests.*]` caches.
- **Built-in shorthands:** provide default `quest run check` (`quest test --tier gate --tag check`), `quest run test` (`quest test --tier gate --tag test`), `quest run gate` / `quest run ci` (`quest test --tier gate`), and `quest run fix` / `quest run fmt` (`quest fmt`), overridable by explicit `[tasks.<name>]` entries. Preserve `justfile`'s `_test` behavior on Windows (where repos keep `windows-*` at `tier = "nightly"` so they never block unrelated `main` candidates — fall back to `--tier nightly` when the host platform has no `gate` tasks, or use explicit `[tasks.check]`/`[tasks.test]`/`[tasks.gate]` overrides) and on Linux/macOS hosts without Nix so contributors without Nix never get a silent 0-task pass or broken check path.
- **Opt-in built-in language recipes (`[recipes]`):** add explicit `[recipes]` tables (`lint`, `rust`, `ts`, `python`) in `quest.toml` matching `quest.lib.mkFlake`'s presets and expanding purely in `packages/core/src/manifest.ts` into standard read-only, file-scoped, cacheable `ManifestTask`s:
  - `lint`: read-only format checks (`quest fmt --check` or per-language check commands without mutating tracked files), `shellcheck`, `actionlint` + `zizmor` (when `.github/` exists), and `quest check` (when `quest/` exists).
  - `rust`: `cargo clippy`, `cargo nextest` (`workspace = "cargo"`, `caches = ["mbx"]`), `cargo deny`, `cargo shear`, `cargo sort`, and `cargo doc`, with per-check booleans (`doc = false`, etc.) and `platforms` overrides.
  - `ts`: `biome check`, `tsc -b`, and `bun test` (`workspace = "js"`).
  - `python`: `ruff check`, `pyright`, and `pytest`.
  - Any explicit `[tests.<name>]` with the same name overrides the generated recipe task cleanly, and `quest test --query` / `quest run` prints the expanded tasks transparently.
- **Dogfood on `kixel-ai/quest`:** migrate `kixel-ai/quest`'s own `quest.toml` onto `[recipes]` + `[tasks.*]`, delete `kixel-ai/quest/justfile`, remove `just` from `devShells.test`/`devShells.server` and gate cancellation tests (replacing `just` child-process fixtures with `quest run` or shell scripts), and update `CONTRIBUTING.md`, `docs/ci.md`, and `docs/nix.md`. Keep `pkgs.just` available in `mkFlake`'s `default` shell (opt-out) until downstream repositories finish migrating, filing a follow-up to remove it once none depend on it.

Non-goals: migrating downstream repositories in this PR (filed as follow-ups after this lands), changing `quest check` away from quest-tree validation, or integrating `mise` toolchains (owned by [mise-windows-toolchain-cache.md](/quest/m0/ci/mise-windows-toolchain-cache.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement; supersedes the "keeping `justfile`" clause of `docs/decisions/2026-11-26-nix-ci-and-caches.md`, recorded in [2026-12-25-fleet-ci-and-quest-run.md](/docs/decisions/2026-12-25-fleet-ci-and-quest-run.md)):

- ✅ Replace `just` completely with `quest run <task> [args...]` backed by `[tasks.*]` and explicit opt-in `[recipes]` in `quest.toml` (rejected: keeping a thin `justfile` for dev menus; moving interactive dev menus to `mise run`, which leaves two task manifests; promoting repo checks to top-level `quest check`/`quest fix` and renaming quest-tree `quest check`; implicit auto-detected recipes without opting in).

Implementation guidance:

1. **Manifest `[tasks.*]` and `[recipes]` expansion (`packages/core/src/manifest.ts`):**
   - Parse `[tasks.<name>]` in the same namespace check (allowing a `[tasks.*]` entry to shadow built-in shorthand names like `fix` or `check`, while rejecting collisions with `[tests.*]`/`[setup.*]` unless explicitly overriding a `[recipes]`-generated task).
   - Parse `[recipes]` with `lint`, `rust`, `ts`, `python` accepting `true | false | { ... }` per-recipe config (e.g., `platforms`, `tier`, individual sub-check toggles, `exclude`, `dev_shell`). Keep `parseQuestManifest` pure by taking optional repository file-existence facts (e.g., `hasGithub`, `hasQuest`, `hasBiome`, `hasDenyToml`, `hasTaplo`) or expanding portable globs deterministically.
   - Ensure `[tests.*]` digest hashing completely ignores `[tasks.*]` entries so editing any interactive recipe never invalidates cached test passes.
   - Support Windows/non-Nix task variants in `[recipes]` when `windows/*` is in the recipe's or repo's `platforms`, emitting `nix = false` (or `toolchain = "mise"` once [mise-windows-toolchain-cache.md](/quest/m0/ci/mise-windows-toolchain-cache.md) lands) tasks without shell-specific quoting traps.
2. **CLI `quest run` (`packages/cli/src/commands/ci.ts`, `packages/cli/src/ci/run.ts`):**
   - `quest run` (no task name) or `quest run --list` prints grouped descriptions of built-in shorthands, `[tasks.*]`, and `[tests.*]` (with `--json` and `quest schema run` support).
   - `quest run <task> [args...]` resolves built-ins (`check`, `test`, `gate`, `ci`, `fix`, `fmt`), `[tasks.*]`, `[tests.*]`, or `[setup.*]`. For `[tasks.*]` with `interactive = true`, attach `stdio: "inherit"`, forward positional arguments as `"$@"` in bash (on Unix and Windows Git Bash / PowerShell cleanly, without `just`'s `/dev/stdin` or `XDG_RUNTIME_DIR` quirks), enter the task's `dev_shell` (reusing the cached shell env delta when warm!), and run `after` setup prerequisites first.
3. **Dogfooding in `kixel-ai/quest`:**
   - Keep `windows-check` and `windows-test` in `kixel-ai/quest`'s `quest.toml` at `tier = "nightly"` (so unrelated `main` candidates never block on the full Windows suite, matching the scoped secondary-platform gate rule) and preserve `justfile`'s `_test` Windows nightly fallback + non-Nix Linux/macOS fallback (skipping Nix-evaluator `package-*` tasks and running remaining tasks uncached with `QUEST_DEV_SHELL=$PWD` when `nix` is absent) via built-in fallback or explicit `[tasks.check]` / `[tasks.test]` / `[tasks.gate]` entries.
   - Replace all remaining `justfile` recipes (`_test`, `check`, `test`, `gate`, `ci`, `install`, `fast`, `review-sandbox`, `fix`, `build`, `compile`, `run`, `prices`, `prices-merge`) with built-ins and `[tasks.*]` in `quest.toml`, adopt `[recipes]` (`lint`, `ts`) for `format`, `actionlint`, `shellcheck`, `quest-check`, `tsc`, and `test-packages`, and delete `justfile`.
   - Update `packages/cli/test/gate.test.ts` and `.github/workflows/gate-macos.yml` so gate cancellation tests no longer require installing `just`.
   - Update `AGENTS.md`, `CONTRIBUTING.md`, `docs/ci.md`, `docs/nix.md`, and `llms.txt` (`scripts/docs.test.ts` verifies CLI/docs parity).
4. **Tests:**
   - Core unit tests for `[recipes]` expansion, per-check overrides/disables, `[tasks.*]` parsing, sub-manifest prefixing, and proof that editing `[tasks.*]` leaves every `[tests.*]` digest unchanged.
   - CLI integration tests for `quest run` listing, argument forwarding (including spaces/flags), `after` setup execution, interactive stdio pass-through, and built-in shorthands (`check`, `test`, `gate`, `fix`).

## Required

- [Add multi-arch platforms, composable includes, artifact handoff, and static platform planning to quest.toml](/quest/m0/ci/multi-arch-manifest-and-artifacts.md) - provides `arch`/`platforms` and `include = [...]` sub-manifest support that `[tasks.*]` and `[recipes]` build on

## Related

- [Integrate mise lockfile toolchains for cacheable Windows and non-Nix tasks](/quest/m0/ci/mise-windows-toolchain-cache.md) - pairs with `[recipes]` for reproducible Windows execution
