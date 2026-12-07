# [M] Build static repo hygiene checks into quest

## Goal

Run the generic static hygiene checks that currently live only in `moq-dev/moq/sh/` directly from `quest` (`quest lint` and/or `quest check`), auto-detecting language-specific rules from root manifests so every repository enforces them with zero copied shell scripts.

## Plan

Migrate the generic invariants from `moq`'s `sh/text.sh`, `sh/large-files.sh`, and `rs/justfile` into native TypeScript checks in `packages/cli`:

- **Universal text and binary checks**:
  - Reject em dashes (`U+2014`) in tracked text files (skipping `*.lock` and binary files).
  - Reject tracked/untracked binary files over 500 KiB unless listed with a reason in an allowlist file, and fail on stale or unreasoned allowlist entries.
- **Rust checks** (auto-enabled when `Cargo.toml` exists):
  - Reject `#[doc(hidden)]` in `*.rs` files.
  - Reject `env!("CARGO_MANIFEST_DIR")` outside lines with `include!` in `*.rs` files (prevents checkout-path cache busting in `mbx`).
  - Reject `set_var(` and `remove_var(` calls in `*.rs` files.
  - Reject tracked `[patch]` sections in `Cargo.toml` and `paths` overrides in `.cargo/config.toml`.
- Wire the checks into a CLI command (`quest lint` or `quest check` flag) so `quest.toml` tasks and `nix flake check` can invoke them fast and read-only, with clear per-file diagnostics and opt-out documentation only where genuinely needed.

Tests: unit and fixture tests covering each violation, valid exceptions (`*.lock`, `include!`, allowlisted binaries, stale allowlist entries), and auto-detection when `Cargo.toml` is absent vs present.
