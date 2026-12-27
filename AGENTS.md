Quest is the public CLI for the quest-tree contract, PR workflow, and skills; telemetry goes to kixel.quest, and quest/PR state stays on the forge. Built-in model ladder per size; a host may override it in `models.json`.

- Keep always-loaded rules (`packages/cli/assets/CONTEXT.md` + primary `packages/cli/assets/context/*`) tiny so they fit in one hook; put workflow sections in `packages/cli/assets/AGENTS.md` and per-workflow skills in `packages/cli/assets/skills/`.
- Plan maintainer host work (services, runners, deploys) in `kixel-ai/dotfiles` (private), not here; refer to hosts here by role only.
- Ask before editing `CONTRIBUTING.md`, `packages/cli/assets/CONTEXT.md`, `packages/cli/assets/AGENTS.md`, or `packages/cli/assets/skills/` unless requested; audit transcripts across hosts before changing rules or skills.
- Never route `advice` quests or adversarial advice to Codex/Astra (`packages/cli/src/review/models.ts`); use Neon (or Opus), since Astra goes down review rabbit holes.
- Run at most one writer and one reviewer experiment at a time (`packages/cli/test/experiments.test.ts`), split 75/25 by independent hash; judge on cost, rounds, and fixed findings.

## Upstreams & Downstreams

- **Upstreams**: `kixel-ai/token-max` (`flake.nix`, used by `quest review` and `quest records flush`).
- **Downstreams**: `kixel-ai/dotfiles` (private), `moq-dev/moq`, `moq-dev/moq.pro` (private), `kixel-ai/rind`, `kixel-ai/kixel.ai` (private), `kixel-ai/rattle2`, `kixel-ai/swole`, `moq-dev/studio`, `moq-dev/kodecs`, `moq-dev/web-transport`, `kixel-ai/crabx`, and `kixel-ai/token-max`.

## Development

- In this checkout, `quest` means `bun run --silent quest`. Run `quest review` and `quest pr land` with an installed `quest` outside the checkout (`--root` as needed).
- Pre-production: change formats, schemas, flags, and on-disk state directly (no migrations or shims).
- Keep `README.md` a short pitch, `--help` to usage, and reference detail in `docs/`.
- Import other packages by name (`scripts/boundaries.test.ts`); run `just check` and `just test` before handing off (a missing tool is a failure). PRs land as squash merges.
- Ask before commenting on repositories outside `kixelated`, `moq-dev`, and `kixel-ai`.

Quests: before any work, run `quest context` and follow it, or read https://github.com/kixel-ai/quest/blob/main/docs/context.md where `quest` is not installed, unless this session already holds its rules.
