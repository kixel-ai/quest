# Split the workspace into CLI, core, server, and cache packages

Status: Partly superseded

Superseded by:

- [Make kixel.quest a read-only ClickHouse visibility layer](2026-12-01-clickhouse-visibility.md)

## Record

The maintainer settled the workspace layout and internal deployment on 2026-11-29 (amended 2026-12-01 below): the CLI and shared core live in `packages/cli` and `packages/core`, the ClickHouse visibility server moves to `packages/server`, and the stateless cache Worker moves to `packages/cache` (retiring `packages/web` after cutover). Both server and cache Worker import the same `packages/core` as the CLI. Public Nix flake consumers keep their current input and outputs.
