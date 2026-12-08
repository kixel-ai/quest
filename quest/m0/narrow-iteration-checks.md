# [S] Iterate with narrow checks before full local checks

## Goal

Widen `assets/CONTEXT.md` (and reconcile `assets/context/rust.md` and `docs/context.md`, informed by past host transcripts per `tune-instructions`) so agents iterate with the narrowest check covering their current edit while reserving full local checks for the final ready head without adding full-suite runs to intermediate pushes.

Non-goals: changing per-run build cost in downstream repositories (such as [moq-dev/moq#10647](https://github.com/moq-dev/moq/issues/10647)) or changing `quest gate` scheduling.

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1664](https://github.com/kixel-ai/quest/issues/1664)): ✅ explicitly authorized editing `assets/CONTEXT.md`, `assets/context/rust.md`, and `docs/context.md` to add narrow-iteration guidance while keeping intermediate review-fix pushes free of forced full-suite runs (rejected: keeping current `CONTEXT.md` wording; forcing full `just check`/`just ci` before every intermediate push; embedding tool-specific flags like `-p <crate>` or `swole` in `assets/CONTEXT.md`).

- Check past Claude Code and Codex transcripts across hosts per `tune-instructions` to see why agents repeat full `just check` and `just ci` runs at 20 s to 4 min intervals during iteration (roughly 300+ CPU-hours/week across `moq`, `rust2`, and `moq.pro`).
- Widen the existing rule in `assets/CONTEXT.md` (currently "Before pushing, run the checks your changes affect locally ... Before marking a PR ready, run the full local checks once on its final head and `/quest-review`") following `quest guide prompting`: keep it brief, generic (no tool/flag examples), and within Claude Code's 10,000-character hook limit. Clarify that during edits agents run the narrowest check covering the change (broadening earlier only when shared dependencies, feature flags, or wire contracts warrant it) and run the full local checks once on the final head before marking ready, without making every intermediate push pay for a full suite.
- Reconcile `assets/context/rust.md` ("Run tests through the repository's own test command where it has one (such as `just test`)") so it does not contradict narrow crate/test iteration in Rust repositories while keeping `.config/nextest.toml` / `RULES.nextest` intact.
- Regenerate `docs/context.md` to stay in sync (`test/rules.test.ts`).
- Verification: `just check` and `just test` pass, including the `docs/context.md` sync check and `assets/CONTEXT.md` 10,000-character limit.

## Role

- advice - prompt wording and transcript-backed instruction tuning

## Closes

- [#1664](https://github.com/kixel-ai/quest/issues/1664)
