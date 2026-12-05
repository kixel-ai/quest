# Cached diff-scoped test runner (`quest test`)

## Goal

Make `quest test` (replacing `quest run`) eliminate duplicate local and CI CPU across Rust and JS/TS repositories (unblocking `moq` and the rest of the fleet from retiring custom dispatch and selection scripts) via diff-scoped Cargo crate and JS/TS workspace-package selection, batched execution of cache misses with per-unit pass caching (including strict-completeness partial-failure JUnit caching), semantic devShell and lockfile invalidation, and remote cache support for scoped JS package names. Keep Nix for toolchains, `mbx` for Rust compilation, and [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) for cross-host cache transport; leave Bazel/Buck2 adoption (dropped after the [Buck2 spike](/docs/spikes/buck2.md) measured no gain over per-crate `quest run` plus mbx), non-Rust/JS language graphs, and per-folder nested `quest.toml` caching out of scope.

This epic finishes once `quest test` ships with diff-scoped Cargo and JS/TS batched execution, semantic flake/lockfile invalidation, remote scoped-unit cache support, and this repository's `quest.toml` migrated onto it.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - established the original `quest run` and local task cache that this epic evolves
- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - delivers cross-host remote task-result lookup and upload so `main` CI warms local and queue runs
