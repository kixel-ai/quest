# [M] Split CLI commands into lazy per-command modules, topic docs, and per-domain CLI tests

## Goal

Eliminate the highest-frequency CLI source, documentation, and test conflict hotspots (`packages/cli/src/main.ts`, `packages/cli/src/commands/{pr,telemetry,review,quest,ci}.ts` at 47%–65% 24 h overlap rates, `docs/{pull-requests,telemetry,review}.md`, and mega-tests `packages/cli/test/{cli,hooks,next,send,hold,status}.test.ts`) while cutting CLI cold startup time from ~159 ms to ~45 ms by giving each command its own module with lazy action imports.

Non-goals: renaming, removing, or changing CLI subcommands or flags (tracked in [cli-redesign](/quest/m1/cli-redesign/README.md)), editing shipped agent prose in `packages/cli/assets/` or `docs/context.md` (tracked in [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md)), or breaking existing `docs/*.md` entry URLs.

## Plan

Decided 2026-12-25 (maintainer authorization, conflict-magnet & startup audit): ✅ give every CLI command its own module under `packages/cli/src/commands/` with lazy `await import(...)` inside Commander action handlers, split the three largest reference doc magnets (`docs/{pull-requests,telemetry,review}.md`) into focused topic pages linked from their existing index docs, and split the 6 mega CLI test files by subcommand/domain; explicitly keep `packages/cli/assets/CONTEXT.md` + `docs/context.md` (`${CONTEXT}\n${CHECKED_CONTEXT}`) untouched here because they serve distinct surfaces (hook-injected vs CLI-less full rules) and active PR [kixel-ai/quest#2454](https://github.com/kixel-ai/quest/pull/2454) already shrinks shipped prose (rejected: keeping multi-command `commands/{pr,quest,ci,telemetry}.ts` files; eager top-level imports of every command's implementation; deleting `packages/cli/assets/CONTEXT.md`).

Implementation:

- **Per-command CLI modules with lazy action imports (`packages/cli/src/commands/`, `packages/cli/src/main.ts`)**:
  - Split multi-command files (`commands/pr.ts`, `commands/quest.ts`, `commands/ci.ts`, `commands/telemetry.ts`, `commands/review.ts`, `commands/install.ts`, `commands/agent.ts`) into one focused file per command under `packages/cli/src/commands/<name>.ts` (e.g., `commands/gate.ts`, `commands/test.ts`, `commands/check.ts`, `commands/next.ts`, `commands/merge.ts`, `commands/pr.ts`, `commands/review.ts`, `commands/records.ts`, etc.).
  - Keep command metadata (name, description, options, arguments) lightweight and synchronous so `quest --help` and `quest <cmd> --help` stay exact and fast, while loading each command's implementation via dynamic `await import("../...")` inside its `.action(...)` handler so running `quest check`, `quest hook`, or `quest resolve` never loads `review/*`, `telemetry/*`, `ci/*`, or GitHub modules.
  - Sort `COMMANDS` (or organize registration cleanly in `packages/cli/src/main.ts`) without breaking `--help` readability, and verify `bun run build` and `bun run compile` bundle dynamic imports cleanly into both `dist/quest.js` and `dist/quest` (`lifecycle-js` and `lifecycle-bin` pass!).
- **Split high-collision reference docs (`docs/`)**:
  - Split the three largest multi-topic doc magnets (`docs/pull-requests.md`, `docs/telemetry.md`, `docs/review.md` — 13–18 commits each in the last 92 commits, 29–51 concurrent overlaps) into focused sub-pages under `docs/pull-requests/`, `docs/telemetry/`, and `docs/review/` (one page per workflow/concept), keeping `docs/pull-requests.md`, `docs/telemetry.md`, and `docs/review.md` as short stable index pages linking to each topic so external links never break.
  - Update internal doc links across `README.md` and `docs/*.md` and check no stale anchors remain.
- **Split CLI mega-test files (`packages/cli/test/`)**:
  - Split `packages/cli/test/{cli,hooks,next,send,hold,status}.test.ts` along subcommand/domain boundaries (e.g., `hooks-claude.test.ts`, `hooks-codex.test.ts`, `hooks-agy.test.ts`, `hooks-rules.test.ts`; `hold-lock.test.ts`, `hold-merge.test.ts`, `hold-retire.test.ts`; `cli-help.test.ts`, `cli-errors.test.ts`, etc.) so concurrent PRs touching different harnesses or PR states add tests in disjoint files and improve parallel worker balance.
- **Verification**:
  - Measure cold startup time of `bun --no-env-file packages/cli/src/bin.ts --help` and `quest check` before/after (verifying significant drop from ~159 ms) and confirm `dist/quest.js` and compiled `dist/quest` pass `lifecycle-js` and `lifecycle-bin` with lazy imports bundled cleanly.
  - Run `just check && just test`.

## Related

- [CLI and internal API simplification](/quest/m1/cli-redesign/README.md) - orthogonal command renames and consolidations
- [Cut shipped agent prose by about two thirds and encode its rules in the CLI](/quest/m1/cut-shipped-agent-prose.md) - owns shipped `packages/cli/assets/` prose trims
- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - coordinates CLI/doc drift test against the live Commander tree
