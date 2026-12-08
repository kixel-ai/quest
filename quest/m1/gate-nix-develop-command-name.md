# [M] Resolve dev-shell-only inner programs in quest gate logs

## Goal

Resolve the inner program of Nix dev-shell wrappers (`nix develop`, `nix shell`, `nix-shell`) against the child's effective dev-shell `PATH` without a second Nix evaluation so `quest gate` logs dev-shell-only tools accurately (including `lake env` and `lake build`), log `nix develop ?` on unverified inner commands, and add those labels to `packages/server/test/wire.ts` while preserving `#747`'s verified-executable privacy contract.

Non-goals: retroactively rewriting historical gate log rows, starting a second `nix develop` evaluation per gated command, or logging raw arguments or `PATH` entries.

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1640](https://github.com/kixel-ai/quest/issues/1640)): ✅ add `lake` (covering `env` and `build`) to `SUBCOMMANDS`/`VERBS` and log `nix develop ?` when a Nix wrapper's inner command does not resolve to an executable in the child's effective `PATH`, keeping plain `nix develop` distinct (rejected: resolving `PATH` without adding `lake` subcommands or keeping plain `nix develop` fallback for unverified inner commands). Rollout follows expand-before-contract: [gate-nix-develop-command-name-wire.md](/quest/m1/gate-nix-develop-command-name-wire.md) widens and deploys the server validator first so upgraded CLIs do not have host-metrics or session uploads rejected.

Today `packages/cli/src/gate.ts` calls `argvName(command, runs(env, cwd))` before spawning the child. Because `runs()` checks only the host `PATH`, dev-shell-only tools like `lake` resolve to `?` and fall back to `"nix develop"` (mislabeling ~10% of gated CPU on hosts running Lean/rind).

- Resolve the inner command at the existing child execution boundary using the dev shell's effective `PATH` without spawning a second `nix develop` evaluation (for example, wrapping `--command` with a lightweight probe+`exec` shim that resolves only the verified basename/allowed subcommand back to the parent over a side channel before `exec`ing the inner command, preserving stdio, exit status, and signal delivery).
- Check relative executable paths (like `admin/prove` under `nix develop <dir>`) so they resolve against the child's working directory rather than falling back to `nix develop`.
- Promote `"lake"` into `SUBCOMMANDS` and `"env"` into `VERBS` in `packages/core/src/core/command.ts` (removing the temporary validator-only accept branch added in [gate-nix-develop-command-name-wire.md](/quest/m1/gate-nix-develop-command-name-wire.md)), and emit `<tool>` / `<tool> <sub>` (such as `lake env` and `lake build`) for verified shell-only tools, `nix develop ?` for unverified/missing inner tools, and keep plain `nix develop --command true` distinct (logged as `true` / `nix develop` per existing rules). Never transmit raw arguments, custom scripts, or `PATH` values off-host.
- Add `lake build`, `lake env`, and `nix develop ?` to the canonical payloads in `packages/server/test/wire.ts` (for both `records` and `hostMetrics`) so `server-skew` locks them in against future regressions.
- Coordinate with [kixel-ai/quest#1604](https://github.com/kixel-ai/quest/pull/1604) if it is still open when starting, since both touch `packages/cli/src/gate.ts`.
- Add tests covering a shell-only tool (not on host `PATH`), `lake env` vs `lake build`, a missing/unverified inner tool (`nix develop ?`), a host-only tool absent from the dev shell, and plain `nix develop --command true`, confirming command attribution changes while summed CPU is unchanged.
- Verification: `just check` and `just test` pass (including `server-skew`).

## Waiting

- Host configuration: deploy `packages/server` (and `packages/web` while live) containing the widened `isCommandName` validator from [gate-nix-develop-command-name-wire.md](/quest/m1/gate-nix-develop-command-name-wire.md) before releasing a CLI that emits `lake env`, `lake build`, or `nix develop ?`; verify the deployed server commit includes the widened validator.

## Required

- [Accept lake subcommands and nix develop ? in command-name validators](/quest/m1/gate-nix-develop-command-name-wire.md) - server validator must accept the new labels before the CLI emits them

## Closes

- [#1640](https://github.com/kixel-ai/quest/issues/1640)
