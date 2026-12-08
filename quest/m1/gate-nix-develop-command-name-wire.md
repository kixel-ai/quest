# [XS] Accept lake subcommands and nix develop ? in command-name validators

## Goal

Widen only `isCommandName` in `packages/core/src/core/command.ts` (accepting `lake` subcommands, `env` as a verb, and `nix develop ?` for unverified Nix wrapper inner commands) while leaving `commandName` and `argvName` formatter tables (`SUBCOMMANDS` and `VERBS`) unchanged, so `packages/server` (and `packages/web` while live) accepts the new labels before any CLI release emits them.

Non-goals: changing `commandName`/`argvName` output (including `go env`, `uv env`, or host-`PATH` `lake build`), resolving dev-shell-only inner programs in `packages/cli/src/gate.ts`, or adding the new labels to `packages/server/test/wire.ts`'s sent `PAYLOADS` yet (all deferred to [gate-nix-develop-command-name.md](/quest/m1/gate-nix-develop-command-name.md) after this deploys).

## Plan

`isCommandName` in `packages/core/src/core/command.ts` is a wire contract enforced by `packages/core/src/core/host-metrics.ts`, `packages/core/src/core/record.ts`, and `packages/web/src/schema.ts`. Currently it shares `SUBCOMMANDS` and `VERBS` with the CLI formatters (`commandName`/`argvName`). Adding `"lake"` or `"env"` directly to those shared formatter tables before the server deploys would let an upgraded CLI immediately emit `go env` or `lake build` (when `lake` is on `PATH`), causing the old ingest server to reject the batch with HTTP 400 and `host-metrics.ts` to drop it.

- Update `isCommandName` in `packages/core/src/core/command.ts` only (keeping `SUBCOMMANDS` and `VERBS` unchanged for `commandName`/`argvName`):
  - Accept `"lake"` alongside `SUBCOMMANDS` and `"env"` alongside `VERBS` inside `isCommandName` (via a temporary validator-only check/set that [gate-nix-develop-command-name.md](/quest/m1/gate-nix-develop-command-name.md) folds into the shared tables after deploy).
  - Accept the explicit unverified-wrapper form `"nix develop ?"` (and matching `"nix shell ?"` / `"nix-shell ?"` if emitted) in `isCommandName` without opening arbitrary three-word strings.
- Do not change `commandName` / `argvName` output yet and do not add these labels to `packages/server/test/wire.ts`'s `PAYLOADS` yet (so `server-skew` passes against the pre-change base).
- Add unit tests in `test/command.test.ts` and server/web schema validator tests confirming `isCommandName` accepts `lake env`, `lake build`, `go env`, and `nix develop ?` (while rejecting arbitrary three-token strings and unverified subcommands) AND confirming `argvName`/`commandName` still emit the unchanged pre-rollout labels (`go`, `lake`, `nix develop`).
- Verification: `just check` and `just test` pass (including `server-skew`).

## Related

- [Resolve dev-shell-only inner programs in quest gate logs](/quest/m1/gate-nix-develop-command-name.md) - CLI formatter and emit step once this widened validator is deployed on `kixel.quest`
