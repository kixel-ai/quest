# [S] Move this repository's member-package tests onto JS workspace selection

## Goal

Replace `quest.toml`'s `test-server` and `test-cache` with one `test-packages` task (`workspace = "js"`), so a change reruns only the member packages it reaches and each package caches its own pass. This is the contract half of [#1454](https://github.com/kixel-ai/quest/pull/1454), which ships the CLI support but leaves this repository's `quest.toml` alone, because older installed CLIs on the merge and land hosts run `quest check` on the head's `quest.toml` and refuse `workspace = "js"`.

## Plan

Restore the migration from #1454's head `6da957bc038491d09ce9c1e7b35ab9cb704bec29`. It branched from main at `005acfec4`, before [#1465](https://github.com/kixel-ai/quest/pull/1465) moved `nix/` from `[repo] invalidate_all` to `[repo] shell`, so take its change as `git diff 005acfec4 6da957bc0 -- quest.toml justfile packages/cache/package.json packages/server/package.json packages/server/test/schema.test.ts` and apply it atop current main (a diff against main would undo #1465), keeping `shell = ["nix/"]` and its comment:

- `test-packages` (`workspace = "js"`) replaces `test-server` and `test-cache`, running `NODE_BIN="$(command -v node)" bun run --elide-lines=0 $QUEST_BUN_FILTERS test`. It has no `paths`: any change selects the task and package selection narrows it. Bun's test preload files (`test/preload.ts`, `test/state.ts`, `test/budget.ts`) go in `inputs`, since they are no source's import.
- `exclude_units` leaves out `@kixel-ai/quest-cli` and `@kixel-ai/quest-core`, which have no suite of their own, and `@kixel-ai/quest-web`, whose three Vitest projects run after a setup step that generates assets.
- `packages/server` and `packages/cache` gain `test` scripts. The cache script runs `"${NODE_BIN:-node}" ../../node_modules/vitest/vitest.mjs run`, since script-mode Bun aliases `node` to itself and the cache Worker's Vitest needs Node; Bun overwrites `NODE` in a script's environment, hence the different name.
- `package.json` and `bun.lock` leave `invalidate_all`, which keeps only `bunfig.toml` and `packages/web/bunfig.toml` (`nix/` already left it for `[repo] shell`), and become `inputs` of every root-level task except `actionlint` and `shellcheck`, which run no JS, so a lock bump reruns only the packages it reaches. Reword the `[repo]` comment for the shorter `invalidate_all`, and the `[tests.package]` comment, which says `invalidate_all` selects it for the root manifests, to say its `inputs` do.
- `packages/server/test/schema.test.ts` names the CLI entry as the one relative literal `../../cli/src/bin.ts`, so the scanner follows the CLI's imports into the server package, which spawns it.
- `just check` drops `test-cache` from its pattern, since `test-packages` runs under `just test`, as `test-server` did. `just gate` (the merge queue's entry, which `RISK.md` rates high) runs `quest test --tier` directly for the whole gate rather than passing each picked task as `--only`, since `--only` takes every unit of a workspace task and would run every package whenever the task is selected. A `paths` filter on `test-packages` is no substitute: for a workspace task, `paths` also add files outside the members to every package's digest.

Tests: `just gate`, `just check`, and `just test` pass. A second `just test` takes per-package cache hits for both `test-packages:@kixel-ai/quest-cache` and `test-packages:@kixel-ai/quest-server`. A first run batches both packages in one `bun run --filter` invocation and records two passes. Editing only `packages/cache/README.md` with `--base HEAD` logs `test-packages selects 1 of 2 packages` and runs only the cache package. `quest check` with the merge and land hosts' installed CLI passes on the head.

## Waiting

- Maintainer (action): confirm that the installed `quest` on the merge and land hosts includes #1454's merge commit, by checking that `quest --version` names a build at or after it, or that `quest --root <checkout of #1454's head 6da957bc0, whose `quest.toml` has `workspace = "js"`> check` passes there (a checkout without the migrated manifest passes whether or not the CLI can parse it). Otherwise those hosts refuse this quest's `quest.toml`.
