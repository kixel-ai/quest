# Slim Quest to its high-value core and trim docs and CLI help

## Goal

After every child deletion and simplification quest merges, trim `packages/cli/src/main.ts`'s inline `.description(...)` essays down to crisp flag and usage help and rewrite root `README.md` from a 4,592-line manual into a ~150-line pitch and quickstart, moving long-form reference material into `docs/`.

Non-goals: deleting `quest pr` (kept for thread replies/resolution and fork-aware >100-file listing), `quest test` (`quest.toml`), `quest.lib.mkFlake`, `quest fmt`, `quest advise` (pending its Dec 24 A/B readout), ClickHouse transcript uploads, or any of the 13 shipped skills in `assets/skills/`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ slim `packages/cli/src/main.ts` `.description(...)` essays to crisp flag and usage help and cut `README.md` to a ~150-line pitch plus quickstart with reference docs under `docs/` (rejected: keeping detailed `--help` prose in `main.ts`; keeping `README.md` and `--help` as-is).

- Wait for all child quests in this epic to merge so `README.md`, `docs/`, and `packages/cli/src/main.ts` are rewritten once against the final trimmed CLI surface.
- Replace multi-paragraph `.description(...)` blocks in `packages/cli/src/main.ts` with concise one-line summaries and clean flag descriptions, keeping `--help` examples synced with `README.md`.
- Cut root `README.md` to ~150 lines covering the value proposition, install/try-it quickstart, core quest-log workflow, local multi-model review, and links to `docs/` for command reference, CI (`quest.toml` / `mkFlake`), and self-hosted server/cache setup.
- Move surviving deep-dive sections from `README.md` into focused `docs/*.md` files and drop every section for deleted commands (`lint`, `configs`, `new`, `mise`, `usage`, `messages`, `worktree`, `agent`, `land`, `records install`/`uninstall`, `login`/`logout`, `audit`, `RISK.md`).
- Verification: `just check`, `just test`, and `quest --help` / subcommand `--help` outputs stay consistent with `README.md`.
