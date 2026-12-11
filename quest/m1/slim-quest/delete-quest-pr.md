# [S] Delete quest pr subcommands in favor of gh pr

## Goal

Delete the entire `quest pr` command group (`view`, `list`, `create`, `edit`, `comment`, `resolve`) and its redundant GitHub CLI wrapper code, switching shipped skills and docs to call `gh pr` directly.

Non-goals: removing `quest status`, `quest wait`, `quest iterate`, `quest ready`, `quest release`, or `quest merge`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ delete all of `quest pr` and use `gh pr` everywhere (rejected: keeping `quest pr list` or folding it into `quest status --open`; keeping all `quest pr` subcommands). Once `packages/web` (`/forge`) retires, `quest pr` duplicates `gh pr` with no distinct value.

- Remove the `pr` command group (`view`, `list`, `create`, `edit`, `comment`, `resolve`) from `packages/cli/src/main.ts`.
- Delete `packages/core/src/github/view.ts` and any `packages/core/src/github/files.ts`, `packages/cli/src/writes.ts`, `packages/cli/src/status.ts`, and `packages/cli/src/rules.ts` branches only used by `quest pr`.
- Update `assets/AGENTS.md` and `assets/skills/` (`brainstorm.md`, `run.md`) to use `gh pr list` (with `--json` where changed files are needed) instead of `quest pr list`, and remove `quest pr` from `README.md`.
- Remove `quest pr` test cases (`test/pull-files.test.ts` and `quest pr` CLI tests).
- Verification: `just check` and `just test` pass.

## Required

- [Retire legacy Cloudflare Worker monolith](/quest/m0/visibility/retire-cf-worker.md) - removes `/forge` proxy routing that `quest pr` previously shared
