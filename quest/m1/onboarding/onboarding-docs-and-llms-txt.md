# [M] Add CI-checked llms.txt and fix external onboarding docs

## Goal

Ship a curated root `llms.txt` validated in CI against registered CLI commands, `quest schema`, and all internal documentation and CLI-help links/anchors, and fix external onboarding gaps and stale package names across `README.md`, `SETUP.md`, `docs/getting-started.md`, `docs/ci.md`, and `docs/telemetry.md`.

Non-goals: changing CLI command behavior, adding a `quest llms` subcommand, or duplicating `packages/cli/assets/` edits in PR [#2454](https://github.com/kixel-ai/quest/pull/2454).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ ship a curated root `llms.txt` backed by an automated CI test checking command/schema sync and internal doc + CLI `--help` links and anchors (rejected: static unverified `llms.txt`; adding a bundled `quest llms` CLI subcommand).

Implementation:

- **Root `llms.txt`** (llmstxt.org layout, concise and strictly grounded in shipped behavior):
  - One-sentence definition and explicit scope boundary separating **Standalone CLI** (local quest tree, GitHub PR workflow, local multi-model review — works without Nix or Kixel Quest) from **Optional infrastructure** (Nix dev shells, `quest-land`, Kixel Quest ClickHouse/caches).
  - Prerequisites (`Git >= 2.41`, `gh` or `GH_TOKEN`, GitHub "Allow auto-merge" or `--direct`, Linux `bwrap`+`socat`, Claude Code and/or Codex) and exit-code contract (`0`/`1`/`2`/`3`).
  - Grouped CLI command overview, `quest schema` list, and high-frequency agent pitfalls (`--root` before `fmt`, `quest help fmt`, `unblocked <path>` forbids `--json`, `models --role` takes `code|review` with `code` covering `advice`, `merge --land` needs a 40-char SHA).
  - Curated doc links with `## Optional` separating `docs/nix.md`, `docs/merge-queue.md`, `docs/caching.md`, `docs/github-actions.md`, and `docs/telemetry.md`.
- **Onboarding docs (respecting `AGENTS.md`: short `README.md`, reference detail in `docs/`)**:
  - `README.md`: include the standalone shell installer (`curl -LsSf https://github.com/kixel-ai/quest/releases/latest/download/quest-installer.sh | sh`) directly in the Try it install block alongside `mise` and `nix`, add a one-line prerequisites note, split the Reference table into Core workflow vs Optional CI/Nix/Server, and link `llms.txt`.
  - `SETUP.md` and `docs/getting-started.md`: add a concise Prerequisites & GitHub settings checklist covering Git ≥ 2.41, `gh auth login` / `GH_TOKEN`, enabling GitHub "Allow auto-merge" and choosing a merge method (or passing `--direct`), committing and pushing quests to the upstream default branch before `quest start`, Linux `bwrap`+`socat` for Claude Code reviews, and marking `token-max` strictly optional unless running `quest records flush`.
  - `docs/ci.md` and `docs/telemetry.md`: replace stale `quest/core` package references with `@kixel-ai/quest-core`.
- **CI drift & link-integrity check (`scripts/` or `packages/cli/test/`, wired in `quest.toml`)**:
  - Assert that `llms.txt` names every registered top-level command (from `packages/cli/src/main.ts`) and every `quest schema` target, so `quest/m1/cli-redesign/` and future CLI PRs update `llms.txt` in lockstep (leaving `` `quest <subcommand>` `` prose extraction across `docs/` and `assets/` to [cli-hooks-drift-and-orphan-guards.md](/quest/m1/cli-hooks-drift-and-orphan-guards.md)).
  - Validate every relative link, `https://github.com/kixel-ai/quest/blob/main/...` link, `${DOCS}/...` link in `packages/cli/src/commands/*.ts`, and Markdown heading anchor across `README.md`, `SETUP.md`, `CONTRIBUTING.md`, `AGENTS.md`, `llms.txt`, and `docs/*.md` (ignoring code fences and inline code spans).
  - Ensure the task's `paths`/`inputs`/`unit_inputs` in `quest.toml` cover `README.md`, `SETUP.md`, `CONTRIBUTING.md`, `AGENTS.md`, `llms.txt`, and `docs/` so doc-only PRs run it.

## Related

- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - owns retiring `quest implementer` and scanning `docs/`/`assets/` for retired subcommands
- [CLI and internal API simplification](/quest/m1/cli-redesign/README.md) - future command renames stay synchronized via the `llms.txt` test
- [Group quest --help by workflow and close schema and flag-help gaps](/quest/m1/onboarding/help-grouping-and-schema-coverage.md) - shared CLI help and schema surface
- [Scope quest.toml Nix and binary-cache checks to declared features](/quest/m1/onboarding/decouple-quest-toml-nix-gate.md) - updates `quest.toml` docs once landed
