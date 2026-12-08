# [M] Resolve dev-shell-only inner programs in quest gate logs

## Goal

Resolve the inner program of Nix dev-shell wrappers (`nix develop`, `nix shell`, `nix-shell`) against the child's effective dev-shell `PATH` without a second Nix evaluation so `quest gate` logs dev-shell-only tools accurately, add `lake` (with `env` and `build`) to `SUBCOMMANDS`, and log `nix develop ?` on unverified inner commands while preserving `#747`'s verified-executable privacy contract.

Non-goals: retroactively rewriting historical gate log rows, starting a second `nix develop` evaluation per gated command, or logging raw arguments or `PATH` entries.

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1640](https://github.com/kixel-ai/quest/issues/1640)): ✅ add `lake` (covering `env` and `build`) to `SUBCOMMANDS` in `packages/core/src/core/command.ts` and log `nix develop ?` when a Nix wrapper's inner command does not resolve to an executable in the child's effective `PATH`, keeping plain `nix develop` distinct (rejected: resolving `PATH` without adding `lake` subcommands or keeping plain `nix develop` fallback for unverified inner commands).

Today `packages/cli/src/gate.ts` calls `argvName(command, runs(env, cwd))` before spawning the child. Because `runs()` checks only the host `PATH`, dev-shell-only tools like `lake` resolve to `?` and fall back to `"nix develop"` (mislabeling ~10% of gated CPU on hosts running Lean/rind).

- Resolve the inner command at the existing child execution boundary using the dev shell's effective `PATH` without spawning a second `nix develop` evaluation (for example, wrapping `--command` with a lightweight probe+`exec` shim that resolves only the verified basename/allowed subcommand back to the parent over a side channel before `exec`ing the inner command, preserving stdio, exit status, and signal delivery).
- Check relative executable paths (like `admin/prove` under `nix develop <dir>`) so they resolve against the child's working directory rather than falling back to `nix develop`.
- Update `packages/core/src/core/command.ts`:
  - Add `lake` to `SUBCOMMANDS` (with `env` and `build`) so `lake env` and `lake build` remain distinct in gate logs.
  - Distinguish a verified shell-only tool (logged as `<tool>` / `<tool> <sub>`), an unverified/missing inner tool (logged as `nix develop ?`), and a verified trivial shell entry like `nix develop --command true` (logged as `true` / `nix develop` per existing rules).
  - Never transmit raw arguments, custom scripts, or `PATH` values off-host.
- Coordinate with [kixel-ai/quest#1604](https://github.com/kixel-ai/quest/pull/1604) if it is still open when starting, since both touch `packages/cli/src/gate.ts`.
- Add tests covering a shell-only tool (not on host `PATH`), `lake env` vs `lake build`, a missing/unverified inner tool (`nix develop ?`), a host-only tool absent from the dev shell, and plain `nix develop --command true`, confirming command attribution changes while summed CPU is unchanged.
- Verification: `just check` and `just test` pass.

## Closes

- [#1640](https://github.com/kixel-ai/quest/issues/1640)
