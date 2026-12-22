Quest is the public CLI for the quest-tree contract, PR workflow, and skills; telemetry goes to kixel.quest, and quest/PR state stays on the forge. Quest ships one fixed model ladder per quest size with no repo or user config.

- Keep always-loaded rules in `assets/CONTEXT.md` and packs in `assets/context/` concise and generic (matching primary language packs auto-load together within Claude Code's 10,000-char hook limit; topic packs load on demand); put shared workflow sections in `assets/AGENTS.md` and per-workflow skills in `assets/skills/`.
- Plan work on the maintainer's own hosts (services, runners, deploys) in `kixel-ai/dotfiles` (private), not here; refer to individual hosts here only by role.
- Ask before editing `CONTRIBUTING.md`, `assets/CONTEXT.md`, `assets/AGENTS.md`, or `assets/skills/` unless the user or quest explicitly asks for it; before changing context, rules, or skills, audit transcripts across hosts to verify that the data backs up the claim.
- Default to deterministic two-bucket 75/25 A/B splits for substantive model-routing and workflow experiments whenever feasible (independent hashes, 75/25 when confident or 25/75 when piloting; skip for routine wording/prose edits); small samples will not give perfect isolation, but still yield directional signal.

## Upstreams & Downstreams

- **Upstreams**: `kixel-ai/token-max` (`flake.nix`, used by `quest implementer`, `quest review`, and `quest records flush`).
- **Downstreams**: `kixel-ai/dotfiles` (private; host config, runners, and global agent rules), and every repository pinning `kixel-ai/quest` — notably `moq-dev/moq`, `moq-dev/moq.pro` (private), `kixel-ai/rind`, `kixel-ai/kixel.ai` (private), `kixel-ai/code` (private), `kixel-ai/rust2`, `kixel-ai/swole`, `moq-dev/studio`, `moq-dev/kodecs`, `moq-dev/web-transport`, `kixel-ai/crabx`, and `kixel-ai/token-max`.

## Development

- In this checkout, `quest` means `bun run --silent quest`. Run `quest review` and `quest merge` with an installed `quest` outside the checkout (such as `~/.nix-profile/bin/quest`, passing `--root` as needed).
- Keep `README.md` a short pitch and quickstart, `--help` to usage, flags, output, and exit codes, and reference detail in `docs/`; keep examples in all three consistent.
- Worktrees live under `.worktrees/`.
- Run `just check` and `just test` before handing off; a missing tool is a failure, not a check to skip.
- Pre-production: skip backwards compatibility and change formats, schemas, flags, and on-disk state directly (no migrations or shims).
- Pull requests land as squash merges.
- Ask before commenting on repositories outside `kixelated`, `moq-dev`, and `kixel-ai`.

Quests: before any work, run `quest context` and follow it, or read https://github.com/kixel-ai/quest/blob/main/docs/context.md where `quest` is not installed, unless this session already holds its rules.
