# [XS] Key Cargo configuration in task digests by checkout-independent provenance

## Goal

`quest run` hashes each discovered Cargo configuration file by its checkout-independent provenance (repository root, ancestor distance, or Cargo home, plus filename and text) rather than its absolute filesystem path, and bumps the task digest version, so two worktrees or hosts checking out the same commit share task-cache hits.

Non-goals: changing how Cargo resolves configuration precedence or resuming [Share task results across hosts](/quest/m0/ci/task-cache-remote.md).

## Plan

Introduced by [kixel-ai/quest#1001](https://github.com/kixel-ai/quest/pull/1001): `cargoConfigs(top, env)` in `packages/cli/src/run.ts` pushes `[path, text]` where `path` is the absolute filesystem path (`join(dir, name)`), and `digestOf` hashes `cargoConfig` into every cached Nix task. As a result, a checked-in `.cargo/config.toml` or user `~/.cargo/config.toml` produces a different digest per worktree and per CI checkout path, defeating even local cross-worktree disk cache reuse.

- Replace absolute paths in `cargoConfigs` (`packages/cli/src/run.ts`) with checkout-independent provenance keys that preserve Cargo's precedence order (for example: `repo:<name>` for `<top>/.cargo/<name>`, `parent:<depth>:<name>` for ancestor directories, and `home:<name>` for `CARGO_HOME` / `~/.cargo`).
- Preserve the semantics of relative paths inside **all** discovered Cargo configs (repository-local `.cargo/config*`, parent configs, and Cargo-home configs): if any config contains a relative path (such as `linker = "../toolchain/cc"`) that resolves outside the checkout root or depends on checkout depth/location, keep its resolved path provenance or bypass caching for that unit so two worktrees cannot share a digest while invoking different sibling tools.
- Bump `version` in `digestOf` (`packages/cli/src/run.ts`) from `4` to `5` so earlier passes do not collide with the new key format (pre-production, no migration).

Tests: two clones or worktrees at different filesystem paths on the same commit with a checked-in `.cargo/config.toml` produce identical task digests and reuse a cached pass; a checked-in `.cargo/config.toml` with a relative path escaping the checkout (e.g. `linker = "../toolchain/cc"`) does not share a cache key across worktrees pointing to different sibling locations; changing config contents or precedence order changes the digest; unreadable Cargo config still marks the unit uncached.

## Closes

- [#1188](https://github.com/kixel-ai/quest/issues/1188)

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - benefits from cross-checkout digest stability when resumed
