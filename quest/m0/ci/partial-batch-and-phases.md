# [M] Cache passing JS packages on partial failure and add gate-tier fail-fast phases

## Goal

Stop `quest test` from discarding passing JS workspace packages when a sibling package fails, and add optional `phase = "fast" | "main"` ordering in `quest.toml` so cheap syntax/lint/type checks abort failing `pr`/`gate` runs before heavy compile, test, or VM tasks start, without coupling cache digests across tasks or altering `nightly`, `release-gate`, or `weekly` runs.

Non-goals: changing Cargo's complete-batch cache key contract (`digest([batchDigest, crate])` settled in `#1766`/`#1769`), changing how `after = [...]` inherits setup inputs into downstream task digests, or aborting `nightly`, `release-gate`, or `weekly` runs on a `fast` task failure.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ **Gate-tier fail-fast phases in `quest.toml`:** add optional `phase = "fast" | "main"` (default `"main"`) on `[tests.<name>]` so `quest test` runs selected `fast` tasks first and aborts before launching `main` tasks on failure **only on `pr` and `gate` tiers** (bypassable with `--no-phases`, distinct from the existing `--fail-fast` kill-running-tasks flag); `nightly`, `release-gate`, and `weekly` tiers always run all selected tasks so a format/lint failure never drops nightly JUnit/metrics/benchmarks/red-suite signal (rejected: applying phase aborts to cumulative `nightly`/`release-gate`/`weekly` tiers; skipping a manifest field and relying on `after` or repo `justfile` wrappers; reusing `--no-fail-fast`).
- ✅ **Partial pass caching scoped to `workspace = "js"`:** publish cache entries for individual passing packages when a `workspace = "js"` batch partially fails (since JS workspace keys are per package); keep `workspace = "cargo"` on its settled complete-batch cache key (`#1766`/`#1769`).

Implementation design (`packages/core/src/core/manifest.ts`, `packages/cli/src/test.ts`, `packages/cli/src/main.ts`, `quest.toml`, `README.md`):

1. **`phase = "fast" | "main"` in `quest.toml`:**
   - Parse optional `phase` on `[tests.<name>]` (default `"main"`; reject unknown values with a clear manifest error). Reject a `fast` task that declares `after` pointing to a `main` task (setup steps remain valid prerequisites).
   - Add `--no-phases` to `quest test` so `pr`/`gate` callers can explicitly run both phases even when a `fast` task fails (preserving `--fail-fast` with its existing meaning in `main.ts:466`).
   - On `pr` and `gate` tiers (unless `--no-phases` is set), schedule selected `fast` tasks (and their required setup steps) first; if any `fast` task fails, report failures and skip launching `main` tasks. On `nightly`, `release-gate`, and `weekly` tiers, ignore phase gating and run all selected tasks normally.
   - The phase barrier adds no implicit digest dependency between `fast` and `main` tasks (explicit `after = [...]` edges continue contributing prerequisite digests as before).
   - Mark `quest`'s own sub-5s checks (`format`, `tsc`, `tsc-server`, `tsc-core`, `tsc-github`, `tsc-cache`, `quest-check`, `quest-check-mise`, `actionlint`, `shellcheck`) as `phase = "fast"` in `quest.toml`.
2. **Per-package caching on partial `workspace = "js"` failure:**
   - When a `workspace = "js"` task runs multiple packages and exits non-zero, publish cache entries strictly for packages proven to have exited 0 cleanly on unchanged inputs (e.g. via per-package execution/exit attribution), never caching packages that were cancelled, skipped, or affected by mid-run mutations.
3. **Verification:**
   - Add manifest parser and `quest test` unit tests covering `phase = "fast"` aborting before `main` on `gate`/`pr`, `nightly`/`release-gate`/`weekly` continuing through `main` even when a `fast` task fails, `--no-phases` continuing alongside unaffected `--fail-fast`, `fast` cache hits proceeding immediately to `main` with independent digests, and partial `workspace = "js"` batch failure caching only proven-passing packages while leaving Cargo's complete-batch contract untouched.
   - Document `phase` and `--no-phases` in `README.md`.

## Related

- [Accept explicit workspace units and per-unit inputs in quest test](https://github.com/kixel-ai/quest/issues/1782) - complementary workspace-unit ergonomics in `quest test`
