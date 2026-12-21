# [M] Replace Prettier with root Biome formatter and linter

## Goal

Replace Prettier across the entire repository with a single root `biome.jsonc` enabling both Biome's formatter and recommended TypeScript linter rules, deleting Prettier from `package.json`, `.prettierignore`, and `flake.nix`'s custom tarball extraction workaround so the repository dogfoods `quest.lib.mkFlake`'s built-in Biome support.

Non-goals: formatting Markdown or YAML with Biome (keep them disabled as `packages/web/biome.jsonc` did so YAML frontmatter in skills stays intact) or replacing `shfmt` / `nixfmt`.

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ replace Prettier with root Biome enabling both the formatter and recommended linter rules in one migration, gated after `retire-cf-worker` and `slim-quest` so we do not lint-fix ~50k LOC of code slated for deletion (rejected: formatter-only first; migrating before `slim-quest`). Amended 2026-12-21 (maintainer, `/quest-plan`): start now, since the Worker is deleted and `slim-quest` has about 1,000 lines left to remove.

- Add root `biome.jsonc` (matching tab indentation, line width 120, VCS git ignore, Markdown/YAML disabled, recommended linter rules enabled).
- Remove `prettier` from `package.json` (`devDependencies`, `check`, `fix`), leaving `package.json`'s `check` script running typechecking only (so the non-Nix Windows `windows-check` job checks types without needing a separate Biome binary, while Linux gate-tier `[tests.format]` and Nix `treefmt` enforce Biome on every PR). Delete `.prettierignore`, remove the custom Prettier tarball derivation and `settings.formatter.prettier` block from `flake.nix` (letting `nix/mk-flake.nix`'s `hasBiome` auto-detection supply `pkgs.biome` and `treefmt`), and remove `just _web-fix` from `justfile`.
- Update `quest.toml` `[tests.format]` and `justfile` `fix` to run `biome check` / `biome check --write` alongside `shfmt` and `nixfmt`.
- Run `biome check --write .` and fix all real recommended lint findings across the surviving TypeScript codebase (suppressing only narrowly with comments where a rule genuinely conflicts with intentional code).
- Verification: `just check`, `just test`, and `nix fmt -- --ci` pass.

## Related

- [Trim the README and CLI help](/quest/m1/trim-docs-and-help.md) - also edits `packages/cli/src/main.ts`; whichever lands second reruns the formatter
