# [S] Stop bundling quest CLI in mkFlake devShells and switch SETUP.md to host installs

## Goal

Stop putting the `quest` CLI binary into downstream repositories' Nix `devShells` (via `quest.lib.mkFlake` in `nix/mk-flake.nix`) so repo dev shells stop shadowing a host-installed `quest` with stale `flake.lock` pins, while keeping the `quest` flake input in downstream repos for `lib.mkFlake`, pure `checks.quest`, and shared `nixpkgs.follows` (bumped lazily/weekly by Renovate rather than on every `quest` release). Update `SETUP.md`, `docs/getting-started.md`, `docs/windows.md`, and `README.md` to recommend global/host installation (`nix profile`, `mise use -g github:kixel-ai/quest@latest`, or the standalone installer / Windows ZIP) instead of per-repo `devShell` / `mise.toml` pinning.

Non-goals: removing `quest.lib.mkFlake` or `nixpkgs.follows = "quest/nixpkgs"` from downstream `flake.nix` files; removing `questPackage` from pure sandboxed `checks.quest` (which has no host `PATH`); implementing `quest upgrade` (tracked in [quest-upgrade.md](/quest/m1/quest-upgrade.md)); or modifying host timers and downstream repositories directly (tracked in [kixel-ai/dotfiles#1101](https://github.com/kixel-ai/dotfiles/issues/1101)).

## Plan

Decided 2026-12-13 (maintainer, `/quest-plan`):
- ✅ Move `quest` CLI installation out of per-repo `devShells` onto a single host-installed binary (tracking `main` on our own hosts via [kixel-ai/dotfiles#1101](https://github.com/kixel-ai/dotfiles/issues/1101), and `mise` / `nix profile` / standalone installer + `quest upgrade` for third-party contributors), dropping `questPackage` from `mkFlake` `devShells` while keeping the `quest` flake input for `lib.mkFlake`, pure `checks.quest`, and `nixpkgs.follows` (rejected: keeping `quest` in `devShells` and overriding `PATH` in host hooks; keeping per-repo `flake.lock` pins with server-fetched model ladders; splitting `mkFlake` into a separate base flake; keeping per-repo `quest-pin-bump` churn).

Implementation guidance:
- **`nix/mk-flake.nix` and `flake.nix`:**
  - Remove `questPackage` from the packages `mkFlake` adds to `devShells` (`nix/mk-flake.nix:191`), keeping `questPackage` only in pure sandboxed `checks.quest` (`nix/mk-flake.nix:260`) and `packages.default` / `packages.quest` so `nix flake check` stays hermetic and `nix profile add github:kixel-ai/quest` / `nix run github:kixel-ai/quest -- ...` continue working.
  - Update `mkFlake` comments and `flake.nix`'s `mkFlake` checks (`fixtureOf`, verifying `devShells` no longer inject `quest` while `checks.quest` still runs `quest --root ${self} check`).
  - Keep `kixel-ai/quest`'s own development guidance (`bun run --silent quest` in this checkout, host-installed `quest` for `quest review` / `quest merge`), and delete the now-unused `quest-pinned` input from `flake.nix` and `.github/dependabot.yml`.
- **Retire per-repo pin enforcement & cross-version stub churn (`packages/cli/src/hooks.ts`, `packages/cli/src/setup.ts`):**
  - Remove the `checkPin` / `quest hook --pin` wrapper (`packages/cli/src/hooks.ts:734-762,791-798`) that existed only because dev-shell Nix pins shadowed host `quest`.
  - Relax `stubFindings` (`packages/cli/src/setup.ts:230-260`) to verify stub validity (`isStub`) rather than byte-exact match against the running binary's `SKILLS` descriptions (keeping `quest init` as an opt-in refresh) and drop the obsolete "repository's pinned quest" wording at `setup.ts:235` and `hooks.ts:505`.
- **Setup and user docs (`SETUP.md`, `docs/getting-started.md`, `docs/windows.md`, `README.md`):**
  - Replace `SETUP.md`'s "Install and pin" section with global/host installation: `nix profile add github:kixel-ai/quest` (or tracking `main`), `mise use -g github:kixel-ai/quest@latest`, or the standalone shell installer / verified Windows ZIP—explicitly keeping `SETUP.md`'s ask-first rule requiring the user's consent before modifying their global environment.
  - Document keeping `quest` in `flake.nix` *only* when a repository uses `quest.lib.mkFlake` / `nixpkgs.follows` (and `nix run github:kixel-ai/quest -- check` for hosted-runner workflows that lack a host-installed `quest`), never adding `quest.packages.${system}.default` to `devShells`.
  - Update the Uninstall section in `SETUP.md` and `docs/windows.md` to match.
- Verification: `just check`, `just test`, and `nix flake check` (confirming `mkFlake` devShells omit `quest` and `checks.quest` still passes).

## Related

- [Add quest upgrade for standalone and archive installs](/quest/m1/quest-upgrade.md) - sibling third-party upgrade command
- [Split quest land into an internal package and delete land-fix and land-bump](/quest/m1/slim-quest/split-and-trim-land.md) - deletes `land-bump` and `quest-pins`
- [kixel-ai/dotfiles#1101](https://github.com/kixel-ai/dotfiles/issues/1101) - host `main`-tracking timer, `quest-pin-bump` retirement, and downstream `flake.nix` cleanup
