# [S] Add tags to quest.toml tasks and replace justfile task regexes

## Goal

Add optional `tags = [...]` to `quest.toml` task definitions and a repeatable `--tag <name>` filter to `quest test`, then tag this repository's tasks and replace the hardcoded task-name regexes in `justfile` (`just check`, `just test`) with `--tag` filters so adding or renaming a task never silently drops it from local checks.

Non-goals: dropping `justfile` or changing `quest.toml` tiers (`gate`, `nightly`, `weekly`, `release-gate`).

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ add `quest.toml` task `tags` (`quest test --tag`) to replace brittle `justfile` regex filters (rejected: keeping `justfile` regexes as-is).

- Extend `ManifestTask` and `parseQuestManifest` in `packages/core/src/core/manifest.ts` to accept optional `tags: string[]` (non-empty array of valid tag identifiers, deduplicated or rejecting duplicates) on `[tests.*]` entries.
- Add repeatable `--tag <name>` to `quest test` in `packages/cli/src/main.ts` and `packages/cli/src/test.ts`, filtering selected tasks to those carrying any requested tag (combining cleanly with `--tier`, `--only`, `--query`, and `--base` / `--all`), and include `tags` in `--query` JSON output.
- Tag this repository's `[tests.*]` entries in `quest.toml` with `"check"` or `"test"` (including `package` and `tsc-cache` where appropriate), and replace the regex patterns in `justfile` (`_test`, `check`, `test`) with `--tag check` / `--tag test`.
- Add unit tests in `test/manifest.test.ts` and `test/test.test.ts` covering valid/invalid `tags`, `--tag` selection, and `--query` output; update `README.md` / CLI help.
- Verification: `just check` and `just test` pass.
