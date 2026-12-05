# [S] Sync Nix CLI package inputs with shared server modules and check locally

## Goal

Keep `nix/package.nix` and `quest.toml` structurally in sync with the `packages/server` and `packages/cache` modules that `packages/cli` bundles, and run a scoped local Nix package check in `just gate` when its inputs change so missing files fail locally before the merge queue.

Non-goals: changing `quest sync-tree` behavior, writing a custom JS import walker in Nix, or rebuilding the Nix package on unrelated edits (such as server UI or Worker changes).

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1378](https://github.com/kixel-ai/quest/issues/1378)):
- ✅ Extract the CLI-consumed server/cache modules into an owned shared boundary and add a scoped local Nix package check to `just gate` (rejected: including all of `packages/server/src` and `packages/cache/src` whole, which would rebuild the CLI package and rerun CLI checks on unrelated server UI/backfill edits; keeping manual file lists and adding only a local check, which still requires editing 5 lists per new import).

Background and culprit:
- [kixel-ai/quest#1370](https://github.com/kixel-ai/quest/pull/1370) passed local `just check`, `just test`, and pre-push `just ci`, then failed `nix flake check` (`checks.x86_64-linux.package`) in the merge queue because `packages/server/src/sync-tree.ts` added an import of `./repositories` that was missing from `nix/package.nix` (fixed in `1e95071b3af28cbe0fc23529f27ee7ab61532132`).
- `quest.toml` also hand-lists the same `packages/server/src` and `packages/cache/src` files across four tasks (`tsc`, `test`, `lifecycle-js`, `lifecycle-bin`) and is already missing `packages/server/src/repositories.ts`.

Implementation notes:
- Move the modules shared by `packages/cli`'s `sync-tree` (`sync-tree.ts`, `tree.ts`, `clickhouse.ts`, `webhook.ts`, `http.ts`, `github.ts`, `repositories.ts`, and `packages/cache/src/{app-key,crypto}.ts` or their shared boundary) into an owned shared subtree (for example a dedicated subdirectory or shared workspace module boundary) so `nix/package.nix` and `quest.toml` reference whole directories instead of enumerating individual files.
- Keep `packages/core`'s narrower Worker-safe `tsc-core` / `tsc-github` boundaries intact if anything moves near `packages/core`, or use an owned shared subdirectory under `packages/server/src/` (and `packages/cache/src/`) imported by both the server and CLI.
- Add a scoped gate task in `quest.toml` (and include it in `justfile`'s `check` or `gate` selection) that builds the real Nix package derivation (e.g. `nix build --no-link .#quest` on Linux/macOS when Nix is present) whenever `nix/package.nix`, `flake.nix`, `packages/cli/`, `packages/core/`, `assets/`, or the shared boundary changes, while staying out of unrelated edits (such as `packages/web/` or `packages/server/src/ui/`).
- Verify that a missing transitive import inside the Nix package source closure fails the local gate check before reaching the merge queue, and measure the local check cost on affected vs unaffected edits.

## Closes

- [#1378](https://github.com/kixel-ai/quest/issues/1378)
