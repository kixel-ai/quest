# [M] Integrate mise lockfile toolchains for cacheable Windows and non-Nix tasks

## Goal

Integrate `mise` (`mise.toml` + `mise.lock`) strictly as the pinned non-Nix toolchain provider inside `quest test` and `quest run` so Windows (and non-Nix) CI workers run reproducible repo-pinned tools and share content-addressed remote task-cache passes instead of rebuilding uncached on every run:

- **Manifest support (`quest.toml`):** add `toolchain = "nix" | "mise" | "host"` (or allow `mise = true` with `nix = false`) on `[repo]`, `[tests.*]`, `[setup.*]`, `[tasks.*]`, and `[fmt]`, keeping `nix = true` as the default on Linux/macOS and allowing `windows/*` tasks to declare `mise` (falling back to `host` only when unpinned).
- **Execution & env capture:** when a task uses `mise`, resolve its environment via `mise exec --` (verifying `mise.lock` is present and locked, failing loud on missing or unlocked tools rather than silently falling back to ambient host tools) and cache the sanitized non-secret tool PATH delta per `(mise.lock digest, platform)` just like Nix dev-shell env captures.
- **Content-addressed caching for `mise`-locked tasks:** lift the blanket `nix = false` cache ban strictly for `mise`-locked tasks whose `mise.toml` + `mise.lock` are tracked and clean, incorporating the resolved platform entries of `mise.lock` (plus `mise --version` / OS / arch / CPU features when set) into the task digest so Windows workers and Windows dev hosts hit local and remote task caches safely. Unpinned `host` (`nix = false`, no `mise`) tasks remain uncached.
- **Dogfood in `kixel-ai/quest`:** add a pinned `mise.toml` + `mise.lock` covering `kixel-ai/quest`'s Windows toolchain (`bun`, `jq`, etc.) and wire `windows-check` / `windows-test` in `quest.toml` to use it with caching enabled.

Non-goals: using `mise run` as a task runner (`quest run` owns all tasks), replacing Nix on Linux or macOS, or modifying host PowerShell setup scripts in private host configuration (tracked via a coordinated host-config issue).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement):

- ✅ Use `mise` strictly as the pinned non-Nix/Windows toolchain provider integrated into `quest test` and `quest run` so Windows tasks become cacheable and portable, while `quest run` owns all tasks in a single `quest.toml` (rejected: replacing `just` with `mise run`, which splits tasks across two manifests; skipping `mise` integration and leaving Windows tasks uncached behind manual host scripts).

Implementation guidance:

1. **Manifest validation (`packages/core/src/manifest.ts`):**
   - Add `toolchain` (`"nix" | "mise" | "host"`; preserve `nix = false` shorthand mapping to `"host"` when `toolchain` is unset, and reject conflicting `nix = true` with `toolchain = "mise" | "host"`).
   - Require a root `mise.toml` and `mise.lock` (regular files, not symlinks) in `quest check` and `quest test` whenever any task for the target platform declares `toolchain = "mise"`, mirroring the existing `flake.nix` check.
   - Allow `cache = true` (and default caching on `pr`/`gate` tests) and `cpu_features = true` on `toolchain = "mise"` tasks; keep `toolchain = "host"` strictly uncacheable.
2. **Digest & execution (`packages/cli/src/ci/task-cache.ts`, `packages/cli/src/ci/test.ts`):**
   - Key `mise` tasks on the hash of `mise.toml`, `mise.lock` (or the resolved platform tool versions/checksums inside `mise.lock`), the task's `run`/env/inputs/after, and `(os, arch)`.
   - On execution, run `mise install --locked` (or fail loud if tools are missing and offline, with a clear message) or run inside `mise env --json` / `mise exec --` capturing the non-secret env delta keyed by `mise.lock` hash + platform. Strip ambient unpinned tool dirs where appropriate or prepend `mise`'s bin dirs ahead of host `PATH` (preserving `MBX_CARGO_SHIM_DIR` ahead of Rust shims, matching Nix's `mbxShellHook`).
   - Treat `mise.toml` and `mise.lock` changes like `[repo] shell` for `mise` tasks (selecting all `mise` tasks when the lock changes).
3. **Dogfooding & docs:**
   - Add `mise.toml` + `mise.lock` to `kixel-ai/quest` pinned to `package.json`'s Bun version (assert parity in `checks.bun-version` or `quest check` so `package.json`, `flake.lock`, and `mise.toml` never drift!), and switch `windows-check` and `windows-test` to `toolchain = "mise"`.
   - Document `toolchain = "mise"` in `docs/ci.md`, `docs/caching.md`, and `docs/windows.md`.
4. **Tests (`packages/core/test/`, `packages/cli/test/`):**
   - Manifest validation tests (`mise` requires `mise.toml` + `mise.lock`, allows `cache = true`, rejects conflicting `nix = true`).
   - Digest and caching tests proving a `mise`-locked task caches across identical `mise.lock` inputs, invalidates on a `mise.lock` edit, replays reports on hit, and keeps `MBX_CARGO_SHIM_DIR` ahead of `mise` shims.
   - Native Windows verification running `windows-check` / `windows-test` twice and confirming the second run hits the task cache.

## Related

- [Add multi-arch platforms, composable includes, artifact handoff, and static platform planning to quest.toml](/quest/m0/ci/multi-arch-manifest-and-artifacts.md) - multi-platform targeting that pairs with Windows `mise` tasks
- [Replace just with quest run and built-in language recipes](/quest/m0/ci/quest-run-and-language-recipes.md) - built-in recipes emit `mise`-backed Windows tasks
