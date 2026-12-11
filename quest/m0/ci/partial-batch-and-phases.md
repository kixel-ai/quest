# [M] Cache passing workspace units on partial failure and add fail-fast phases

## Goal

Stop `quest test` from discarding passing workspace units when a sibling crate/package fails, and add optional `phase = "fast" | "main"` ordering in `quest.toml` so cheap syntax/lint/type checks abort failing runs before heavy compile, test, or VM tasks start, without coupling cache digests across tasks.

Non-goals: changing how `after = [...]` inherits setup inputs into downstream task digests, splitting workspace commands into one process per crate when all units pass, or altering `nightly`/`weekly` tier semantics.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ **Fail-fast phases in `quest.toml`:** add optional `phase = "fast" | "main"` (default `"main"`) on `[tests.<name>]` so `quest test` runs all selected `fast` tasks first and aborts before launching `main` tasks on any failure (bypassable with `--no-fail-fast`), avoiding `after = [...]` cache-key coupling (rejected: skipping a manifest field and relying on `after` or repo `justfile` wrappers).
- ✅ **Partial workspace pass caching:** publish cache entries for each individual passing unit when a `workspace = "cargo" | "js"` batch partially fails, instead of discarding every unit in the batch.

Implementation design (`packages/core/src/core/manifest.ts`, `packages/cli/src/test.ts`, `quest.toml`, `README.md`):

1. **`phase = "fast" | "main"` in `quest.toml`:**
   - Parse optional `phase` on `[tests.<name>]` (default `"main"`; reject unknown values with a clear manifest error). Reject a `fast` task that declares `after` pointing to a `main` task (setup steps remain valid prerequisites).
   - In `quest test`, schedule selected `fast` tasks (and their required setup steps) first. If any `fast` task fails and `--no-fail-fast` was not passed, report the failures and skip launching `main` tasks (still reporting skipped/cached status clearly).
   - When all `fast` tasks pass (or are cache hits), proceed immediately to `main` tasks. Do **not** mix `fast` task inputs into `main` task digests.
   - Mark `quest`'s own sub-5s checks (`format`, `tsc`, `tsc-server`, `tsc-core`, `tsc-github`, `tsc-cache`, `quest-check`, `quest-check-mise`, `actionlint`, `shellcheck`) as `phase = "fast"` in `quest.toml`.
2. **Per-unit caching on partial workspace failure:**
   - When a `workspace = "cargo"` or `workspace = "js"` task runs a multi-unit batch and exits non-zero, determine which individual units passed vs failed (for example via structured runner output / JUnit / per-unit exit reporting when supported, or running isolated per-unit passes/attribution when a batch fails without per-unit proof) and publish cache passes strictly for units proven to have passed cleanly on unchanged inputs.
   - Never cache a unit whose execution was cancelled, skipped before completion, or affected by a shared-file mutation during the run.
3. **Verification:**
   - Add manifest parser and `quest test` unit tests covering `phase = "fast"` aborting before `main`, `--no-fail-fast` continuing into `main`, `fast` cache hits proceeding immediately to `main` with independent digests, and partial workspace batch failure caching only proven-passing units.
   - Document `phase` and `--no-fail-fast` in `README.md`.

## Required

- [Eliminate quest test, gate, and mkFlake per-run CPU overhead](/quest/m0/ci/engine-overhead.md) - refactors `test.ts` scheduling and single-scan tree hashing that phase gating and partial-batch publishing build on

## Related

- [Accept explicit workspace units and per-unit inputs in quest test](https://github.com/kixel-ai/quest/issues/1782) - complementary workspace-unit ergonomics in `quest test`
