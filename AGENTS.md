Quest is the public CLI for the quest-tree contract, PR workflow, and skills; telemetry goes to kixel.quest, and quest/PR state stays on the forge. Quest ships one fixed model ladder per quest size with no repo or user config.

- Keep always-loaded rules in `packages/cli/assets/CONTEXT.md` and packs in `packages/cli/assets/context/` concise and generic (matching primary language packs auto-load together within Claude Code's 10,000-char hook limit; topic packs load on demand); put shared workflow sections in `packages/cli/assets/AGENTS.md` and per-workflow skills in `packages/cli/assets/skills/`.
- Plan work on the maintainer's own hosts (services, runners, deploys) in `kixel-ai/dotfiles` (private), not here; refer to individual hosts here only by role.
- Ask before editing `CONTRIBUTING.md`, `packages/cli/assets/CONTEXT.md`, `packages/cli/assets/AGENTS.md`, or `packages/cli/assets/skills/` unless the user or quest explicitly asks for it; before changing context, rules, or skills, audit transcripts across hosts to verify that the data backs up the claim.
- Run at most one writer and one reviewer experiment question at a time (`packages/cli/test/experiments.test.ts` enforces it), split 75/25 by an independent hash. End one before adding another, and ship other routing changes directly. Judge them on cost, rounds, and fixed findings, since escapes need thousands of PRs per arm.

## Upstreams & Downstreams

- **Upstreams**: `kixel-ai/token-max` (`flake.nix`, used by `quest implementer`, `quest review`, and `quest records flush`).
- **Downstreams**: `kixel-ai/dotfiles` (private; host config, runners, and global agent rules), and every repository pinning `kixel-ai/quest` — notably `moq-dev/moq`, `moq-dev/moq.pro` (private), `kixel-ai/rind`, `kixel-ai/kixel.ai` (private), `kixel-ai/code` (private), `kixel-ai/rust2`, `kixel-ai/swole`, `moq-dev/studio`, `moq-dev/kodecs`, `moq-dev/web-transport`, `kixel-ai/crabx`, and `kixel-ai/token-max`.

## Development

- In this checkout, `quest` means `bun run --silent quest`. Run `quest review` and `quest merge` with an installed `quest` outside the checkout (such as `~/.nix-profile/bin/quest`, passing `--root` as needed).
- Keep `README.md` a short pitch and quickstart, `--help` to usage, flags, output, and exit codes, and reference detail in `docs/`; keep examples in all three consistent.
- Import another package by its name, never by a relative path out of your own; `scripts/boundaries.test.ts` enforces it. `CONTRIBUTING.md` lists the packages.
- Worktrees live under `.worktrees/`.
- Run `just check` and `just test` before handing off; a missing tool is a failure, not a check to skip.
- Pre-production: skip backwards compatibility and change formats, schemas, flags, and on-disk state directly (no migrations or shims).
- Pull requests land as squash merges.
- Ask before commenting on repositories outside `kixelated`, `moq-dev`, and `kixel-ai`.

Quests: before any work, run `quest context` and follow it, or read https://github.com/kixel-ai/quest/blob/main/docs/context.md where `quest` is not installed, unless this session already holds its rules.
