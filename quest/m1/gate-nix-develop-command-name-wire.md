# [XS] Accept lake subcommands and nix develop ? in command-name validators

## Goal

Widen `isCommandName` in `packages/core/src/core/command.ts` (adding `lake` to `SUBCOMMANDS`, `env` to `VERBS`, and accepting `nix develop ?` for unverified Nix wrapper inner commands) without emitting those labels from the CLI yet, so `packages/server` (and `packages/web` while live) accepts them before any CLI release sends them.

Non-goals: resolving dev-shell-only inner programs in `packages/cli/src/gate.ts` or adding the new labels to `packages/server/test/wire.ts`'s sent `PAYLOADS` yet (both live in [gate-nix-develop-command-name.md](/quest/m1/gate-nix-develop-command-name.md) after this deploys).

## Plan

`isCommandName` in `packages/core/src/core/command.ts` is a wire contract enforced by `packages/core/src/core/host-metrics.ts`, `packages/core/src/core/record.ts`, and `packages/web/src/schema.ts`. Currently it accepts only `program` or `program sub` (`rest.length === 0`, `program` in `SUBCOMMANDS`, `sub` in `VERBS`), and `VERBS` lacks `env` while `SUBCOMMANDS` lacks `lake`. Because CLI senders and the ingest server deploy separately (expand before contract), the validator must widen and deploy before the CLI emits `lake env`, `lake build`, or `nix develop ?`.

- Update `packages/core/src/core/command.ts`:
  - Add `"lake"` to `SUBCOMMANDS` and `"env"` to global `VERBS` (note: adding `"env"` to `VERBS` also allows `<tool> env` for other `SUBCOMMANDS` tools such as `go env` and `uv env`).
  - Allow the explicit unverified-wrapper form `"nix develop ?"` (and matching `"nix shell ?"` / `"nix-shell ?"` if emitted) in `isCommandName` without opening arbitrary three-word strings.
- Do not emit these labels from `packages/cli/src/gate.ts` yet and do not add them to `packages/server/test/wire.ts`'s `PAYLOADS` yet (so `server-skew` passes against the pre-change base).
- Add unit tests in `test/command.test.ts` and server/web schema validator tests confirming `lake env`, `lake build`, and `nix develop ?` are accepted while arbitrary three-token strings and unverified subcommands are still rejected.
- Verification: `just check` and `just test` pass (including `server-skew`).

## Related

- [Resolve dev-shell-only inner programs in quest gate logs](/quest/m1/gate-nix-develop-command-name.md) - CLI emit step once this widened validator is deployed on `kixel.quest`
