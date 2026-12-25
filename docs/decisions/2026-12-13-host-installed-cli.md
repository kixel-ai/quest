# Install one `quest` per host instead of per repository

Status: Current

## Record

Amended 2026-12-13 (maintainer, `/quest-plan`): ✅ Move the `quest` CLI binary out of per-repo `devShells` (`quest.lib.mkFlake`) onto a single host-installed copy (our hosts track `kixel-ai/quest` `main` directly via [kixel-ai/dotfiles#1101](https://github.com/kixel-ai/dotfiles/issues/1101), retiring `quest-pin-bump` and per-repo pin-bump PR churn; third-party contributors use global `mise` / `nix profile` / standalone installer + `quest upgrade`), while downstream repos keep the `quest` flake input only for `lib.mkFlake`, pure `checks.quest`, and shared `nixpkgs.follows` (bumped lazily/weekly by Renovate) (rejected: keeping `quest` in `devShells` with host `PATH` overrides; server-fetched model ladders alone; splitting `mkFlake` into a separate base flake; keeping `quest-pin-bump`).
