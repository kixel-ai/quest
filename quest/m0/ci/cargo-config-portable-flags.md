# [S] Keep task-cache Cargo config digests portable across worktrees

## Goal

Fix cross-worktree task-cache misses in `packages/cli/src/task-cache.ts` so repositories with path-free `-C` flags in `.cargo/config.toml` (such as `moq-dev/moq`'s Android `link-arg` flags) and checkouts at varying depths under `$HOME` hit the task cache across fresh worktrees of the same commit.

Non-goals: dropping `cargoConfig` from non-workspace tasks (which can still invoke Cargo for FFI builds), relaxing `#1769`'s Cargo batch context, or ignoring flags that reference relative or absolute filesystem paths.

## Plan

Verified against `moq-dev/moq` (`4e44b4bd70`) and `packages/cli/src/task-cache.ts`:
1. **Primary root cause:** `packages/cli/src/test.ts:879,902` hashes `cargoConfig` into every cached task (including `toml` and `justfile`). `moq-dev/moq`'s `.cargo/config.toml` sets `[target.'cfg(target_os = "android")'] rustflags = ["-C", "link-arg=-lc++abi", "-C", "link-arg=-Wl,--no-undefined"]`. `portableCompilerFlags()` (`task-cache.ts:56-72`) only permits lint/cfg flags, so `cargoConfigUsesRelativePaths()` returns `true` and embeds checkout path `top` into `location` (`task-cache.ts:167`), causing 0/75 gate-tier task hits across fresh worktrees (~845 s CPU / 119 s wall wasted per worktree).
2. **Secondary root cause:** `discoverCargoConfigs()` (`task-cache.ts:132-136,162-165`) records `parent:${depth}` when walking ancestors, including `~/.cargo/config.toml` on every `mbx` host. Checkouts at different depths relative to `$HOME` (`~/work/moq` vs `~/worktrees/moq/t3-xxx` vs `/tmp/...`) therefore produce different provenance strings and miss across worktrees even when `rustflags` are portable.

Implementation:
1. **Accept provably path-free `-C` flags in `portableCompilerFlags()` (`packages/cli/src/task-cache.ts`):**
   - Recognize path-free `-C` options (including `-C link-arg=-l<name>` with no path separator, `-C link-arg=-Wl,--<flag>` without path/script arguments, and similar pure codegen/linker switches) as checkout-independent.
   - Continue treating any flag that can resolve a path relative to cwd (such as `-C link-arg=-Tmemory.x`, `-C link-arg=@file`, `-L`, or any argument containing `/` or `\`) as non-portable so `location` still isolates by checkout path.
2. **Normalize `$CARGO_HOME` / `~/.cargo` ancestor provenance (`discoverCargoConfigs()`):**
   - When an ancestor config is the user's `$CARGO_HOME`/`~/.cargo` config, represent its provenance consistently (independent of how many directories below `$HOME` the worktree sits) while preserving precedence ordering when a non-home ancestor config shadows or augments it.
3. **Verification (`test/test.test.ts` + live `moq-dev/moq` check):**
   - Unit tests covering: same-commit cross-worktree hits with `moq`-style Android `rustflags` (both trivial tasks and Rust/JS tasks); same-commit hits across worktrees at different depths under `$HOME` and `/tmp` with a `~/.cargo/config.toml`; a path-bearing `-C link-arg=-Tmemory.x` negative control that still misses across checkouts; and deliberate `.cargo/config.toml` edits that still invalidate the cache.
   - Confirm fresh worktrees of `moq-dev/moq` hit cached gate-tier tasks on the same commit.

## Closes

- [#1887](https://github.com/kixel-ai/quest/issues/1887)

## Related

- [Measure residual quest overhead to decide whether quest daemon earns its cost](/quest/m1/daemon.md) - measured the `moq-dev/moq` 0/75 fresh-worktree miss rate
- [Share verified dev-shell derivation cache entries across repository worktrees](/quest/m0/ci/dev-shell-shared-worktree-key.md) - addresses the separate dev-shell evaluation miss across fresh worktrees
