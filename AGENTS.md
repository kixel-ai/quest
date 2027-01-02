Quest is the public CLI for the quest-tree contract, PR workflow, and skills; telemetry goes to `kixel.quest`, and quest/PR state stays on the forge. Built-in model ladders live in `packages/cli/src/review/models.ts` and may be overridden per host in `models.json`.

- Put always-loaded rules in `packages/cli/assets/CONTEXT.md` + primary `packages/cli/assets/context/*` (budget checked by `packages/cli/test/skills.test.ts`), workflow sections in `packages/cli/assets/AGENTS.md`, and per-workflow skills in `packages/cli/assets/skills/`.
- Plan maintainer host work (services, runners, deploys) in `kixel-ai/dotfiles` (private), not here; refer to hosts here by role only.
- Ask before editing `VISION.md`, `AGENTS.md`, or `packages/cli/assets/` (`agent_rules` blocks auto-merge on instructions and assets); audit cross-host transcripts before adding or tightening behavioral prose rules.
- See [docs/ecosystem.md](docs/ecosystem.md) for upstreams and downstreams.

## Development

- In this checkout, `quest` means `bun run --silent quest`. Run `quest review` with an installed `quest` outside the checkout (`--root` as needed).
- Break local CLI flags, formats, and single-repo state directly with zero shims (version local cache filenames only when concurrent host binaries share them). Across deployed boundaries (`packages/server` ClickHouse/ingest, `packages/cache`, forge-posted formats read by `quest-land`, fleet-skewed CLI flags in skills), expand-contract (`server-skew`, `schema-migrate`) and delete the legacy half once rolled out.
- Keep `README.md` a short pitch, `--help` to usage, and reference detail in `docs/`.
- Use `just fast` in the inner loop and `just gate` before handing off (a missing tool is a failure).

Quests: before any work, run `quest context` and follow it, or read https://github.com/kixel-ai/quest/blob/main/docs/context.md where `quest` is not installed, unless this session already holds its rules.
