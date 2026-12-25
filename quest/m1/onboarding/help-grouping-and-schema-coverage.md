# [M] Group quest --help by workflow and close schema and flag-help gaps

## Goal

Make `quest --help`, subcommand `--help`, and `quest schema` accurate and unambiguous for cold-start LLMs and external maintainers by grouping top-level commands, filling incomplete help text, smoothing flag traps, and registering every JSON-emitting command in `quest schema`.

Non-goals: renaming, deleting, or relocating commands owned by [cli-redesign](/quest/m1/cli-redesign/README.md) (`iterate`/`ready`/`release`/`merge`/`status` under `quest pr`, `quest admit`/`wait`/`setup` subcommands, `quest review` subcommands, `quest writer` retirement, or `status --json` array output), or changing `quest fmt`'s argument pass-through contract.

## Plan

Decided 2026-12-25 (maintainer-authorized, `/quest-plan`): ✅ default `--by` to `"maintainer"` when `--settle-afk` is passed on `quest pr decide` (still rejecting any non-`maintainer` `--by` value and accepting explicit `--by maintainer` for existing callers/skills; rejected: keeping `--by maintainer` mandatory when `--settle-afk` only accepts one value; dropping `--by` with `--settle-afk` and breaking existing callers).

Implementation:

- **Grouped top-level `quest --help` (`packages/cli/src/main.ts`, `packages/cli/src/commands/*.ts`)**:
  - Use Commander's `.helpGroup(...)` to organize top-level commands into workflow groups (e.g., `Setup`, `Quest tree`, `Pull requests & review`, `CI & gate`, `Telemetry & plumbing`) so core onboarding commands (`init`, `setup`, `check`, `unblocked`, `start`, `review`, `merge`) appear ahead of internal plumbing (`hook`, `resolve`, `loop`, `records`, `ci`, `cache`).
- **Complete & accurate subcommand `--help`**:
  - `packages/cli/src/commands/install.ts`: add full descriptions, output formats, exit codes, and `${DOCS}` links to `quest init`, `quest uninstall`, and `quest upgrade`; drop retired `cache savings` from `quest setup --help` (matching `docs/telemetry.md`).
  - `packages/cli/src/telemetry/route-command.ts` and `docs/routing.md`: add `--cohort` to the `--json <entry>` option help and spell `quest models <size> --json`.
  - `packages/cli/src/commands/quest.ts`, `packages/cli/src/commands/review.ts`, `packages/cli/src/commands/pr.ts`, `packages/cli/src/commands/telemetry.ts`, `packages/cli/src/commands/ci.ts`:
    - Document exit codes cleanly on `check`, `models`, `pr *`, and `query`.
    - Clarify in `unblocked` option help that `--json`, `--limit`, and `--unclaimed` apply only when ranking (not with `[path]`).
    - Clarify in `models --role` help that `code` also ranks `advice` quests.
    - Note `quest help fmt` in `fmt`'s top-level summary so agents don't lose help to `treefmt --help`.
- **Smooth `quest pr decide --settle-afk` (`packages/cli/src/commands/pr.ts`)**:
  - Default `--by` to `"maintainer"` when `--settle-afk` is passed (making `--by` required only when `--settle-afk` is omitted, while still rejecting `--settle-afk` with any non-`maintainer` `--by`).
- **Complete `quest schema` coverage (`packages/cli/src/commands/schema.ts`, `packages/cli/src/ci/probe.ts`, `packages/cli/src/commands/ci.ts`, `packages/cli/src/commands/quest.ts`)**:
  - Derive schemas with `@kixel-ai/quest-protocol/schema` and expose them through `quest schema` for JSON-emitting commands that don't take `--json`: `gate status` (and `gate admit --probe`), `test --query`, and `loop`, keeping `quest schema` with no arguments listing every supported target cleanly.
- **Tests (`packages/cli/test/cli.test.ts` and relevant command tests)**:
  - Verify grouped help headings, `init`/`uninstall`/`upgrade` help bodies, `pr decide --settle-afk` without `--by`, and `quest schema` outputs validating real sample outputs of `gate status`, `test --query`, and `loop`.

## Related

- [CLI and internal API simplification](/quest/m1/cli-redesign/README.md) - additive polish designed to remain compatible with planned subcommand consolidation
- [Add CI-checked llms.txt and fix external onboarding docs](/quest/m1/onboarding/onboarding-docs-and-llms-txt.md) - keeps `llms.txt` in sync with `quest schema` and help groups
