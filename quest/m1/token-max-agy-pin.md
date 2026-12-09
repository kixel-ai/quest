# [XS] Bump token-max for Antigravity (agy) transcript support

## Goal

Update the `token-max` pin in `flake.lock` once [kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) adds Antigravity (`agy`) transcript discovery and pricing to `token-max sessions`, and verify `token-max sessions` emits priced `agy` records in this checkout's dev shell.

Non-goals: changing `quest`'s session parsing or hooks (covered by [agy-delegated-spend.md](/quest/m1/agy-delegated-spend.md)).

## Plan

- Run `nix flake update token-max` once [kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) merges on `kixel-ai/token-max`.
- Update `mise.toml` / `mise.lock` if `quest mise --check` reports drift.
- Verification: `just check` and `just test` pass, and a real delegated `agy` session's spend reconciles cleanly to its PR in `quest usage` (moved here from agy-delegated-spend.md on 2026-12-08).

## Waiting

- kixel-ai/token-max: land Antigravity (`agy`) transcript discovery and pricing in [kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417); clear once `kixel-ai/token-max`'s default branch emits `harness: "agy"` records in `token-max sessions`.

## Related

- [Capture token spend from delegated and native Antigravity (agy) writer sessions](/quest/m1/agy-delegated-spend.md) - consumes the priced `agy` records from `token-max sessions`
