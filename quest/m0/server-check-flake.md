# [S] Fix silent merge-queue flakes in checks.x86_64-linux.server

## Goal

`nix flake check`'s `checks.x86_64-linux.server` (`kixel-quest-server-check`) logs its failing command and ClickHouse/server diagnostics on every failure path and no longer flakes intermittently in the merge queue.

## Plan

Observed on 2026-12-05 bouncing [kixel-ai/quest#1408](https://github.com/kixel-ai/quest/pull/1408) and [kixel-ai/quest#1400](https://github.com/kixel-ai/quest/pull/1400) (burning a 1h land-fixer timeout on `#1400`) with `builder failed with exit code 1` and zero build output, even after [kixel-ai/quest#1414](https://github.com/kixel-ai/quest/pull/1414) added an `ERR` trap to `nix/server-check.nix`.

- Fix silent exits in `nix/server-check.nix`: enable `set -E` so functions (`start`, `expect`) inherit the `ERR` trap, print an explicit failure reason plus both `clickhouse.log` and `server.log` (noting when empty or missing) on every explicit `exit 1` path (`ping` timeout, `start()` timeout/early exit, `command -v git`, `grep` checks), and keep separate logs across the server restart instead of truncating `server.log`.
- Reproduce and fix the root cause of the intermittent failure (check ClickHouse startup time under load, `kill $server; wait $server; start` port-reuse races on `18080`, or `kixel-quest-server` exiting before flushing logs). Do not mask with retries or looser checks.

Tests: repeated cold runs of `nix build --rebuild .#checks.x86_64-linux.server` (or equivalent) pass reliably, and a forced failure inside `start()` or an explicit `exit 1` branch prints diagnostics.

## Hosts

- linux - `checks.x86_64-linux.server` runs only on Linux

## Closes

- [#1427](https://github.com/kixel-ai/quest/issues/1427)
