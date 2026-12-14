# [S] Run this repository's checks and tests in per-task dev shells

## Goal

Set `dev_shell` on every Nix task in this repository's `quest.toml`, so a Rust, lint or interactive-tool bump stops invalidating unrelated JS passes, and have `checks.mk-flake` fail when a task names a shell the flake does not export or `[repo] cache` does not publish.

## Plan

The [maintainer chose to ship `dev_shell` support first](https://github.com/kixel-ai/quest/pull/1850#issuecomment-7640801913) because the installed merge CLI and land watcher reject the new key (`[setup.cache-types]: unknown key dev_shell`). Reapply the adoption reverted from [b4e8e046](https://github.com/kixel-ai/quest/commit/b4e8e046a5a23ccbe829da09a416e3849da9262b):

- In `flake.nix`, add `devShells.format` (js plus `shfmt`, `nixfmt`), `devShells.test` (js plus Node, GNU time, `just`, `jq`) and `devShells.server` (js plus Node, ClickHouse, `TZDIR`) through `inputsFrom = [ self.devShells.${system}.js ]`, sharing the tool lists and `TZDIR` with `shell`.
- In `quest.toml`, list those and `devShells.js`/`devShells.lint` in `[repo] cache`, and set `dev_shell` on each Nix task: `format` for `format`; `lint` for `actionlint` and `shellcheck`; `test` for `test`, `test-scripts` and `setup.cache-types`; `server` for `test-packages`; `js` for the rest. Keep `package` and treefmt on the default shell.
- In `checks.mk-flake`, assert every Nix task's `dev_shell` (default `default`) is exported and listed in `[repo] cache`. See it fail on an unlisted shell, then run `just check` and `just test`.

Verified 2026-12-13 (/quest-run) that the installed merge CLI and the running land watcher's package both report [2e5cb29](https://github.com/kixel-ai/quest/commit/2e5cb29fb3355b9e10e3a2cf708aa166d77a97d0), which includes the parser. Both selected a gate test with `dev_shell = "sample"` using `quest test --query --tier gate --all --tag demo`.
