# [L] Trim the README and CLI help

## Goal

Trim `packages/cli/src/main.ts`'s inline `.description(...)` essays down to crisp flag and usage help and rewrite root `README.md` from a 3,800-line manual into a ~150-line pitch and quickstart, moving long-form reference material into `docs/`.

Non-goals: deleting `quest pr` (kept for thread replies/resolution and fork-aware >100-file listing), `quest test` (`quest.toml`), `quest.lib.mkFlake`, `quest fmt`, `quest advise`, or any of the 13 shipped skills in `assets/skills/`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ slim `packages/cli/src/main.ts` `.description(...)` essays to crisp flag and usage help and cut `README.md` to a ~150-line pitch plus quickstart with reference docs under `docs/` (rejected: keeping detailed `--help` prose in `main.ts`; keeping `README.md` and `--help` as-is).

- ✅ Start now rather than after the last telemetry removals (decided 2026-12-21, maintainer, `/quest-plan`; rejected: README and help only; waiting for January). The two left, [drop-records-install-shim.md](/quest/m1/slim-quest/drop-records-install-shim.md) and [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md), delete about 1,000 lines and one deprecated subcommand, and each removes its own mentions.
- Keep experiment shares, model ladders, and effort lists out of `--help`: point to `quest models` instead. `quest review --help` is 4,400 words and had kept describing two retired pilots.
- Replace multi-paragraph `.description(...)` blocks in `packages/cli/src/main.ts` with concise one-line summaries and clean flag descriptions, keeping `--help` examples synced with `README.md`.
- Cut root `README.md` to ~150 lines covering the value proposition, install/try-it quickstart, core quest-log workflow, local multi-model review, and links to `docs/` for command reference, CI (`quest.toml` / `mkFlake`), and self-hosted server/cache setup.
- Move surviving deep-dive sections from `README.md` into focused `docs/*.md` files and drop every section for deleted commands (`lint`, `configs`, `new`, `mise`, `usage`, `messages`, `worktree`, `agent`, `land`, `records install`/`uninstall`, `login`/`logout`, `audit`, `RISK.md`).
- Verification: `just check`, `just test`, and `quest --help` / subcommand `--help` outputs stay consistent with `README.md`.
