# [S] Explain a task's cache key material in quest test

## Goal

`quest test --explain-key <task>` prints a stable hash per key field, without running the task or printing values.

Non-goals: storing per-field hashes with remote cache uploads, changing the upload wire format or existing cache digests, or printing raw environment, Cargo config, or file values.

## Plan

Maintainer: ✅ add quest test --explain-key <task> to print a stable hash per key field locally without running the task, printing values, or changing the upload wire format (rejected: also storing per-field hashes with cache uploads; closing).

- Add `--explain-key <task>` to `quest test` in `packages/cli/src/main.ts` (conflicting with `--query` and `--only`). Resolve the named task and any `after` prerequisites needed to compute its digest, respecting `--tier`, `--all`, `--base`, and `--unit` for workspace unit selection, without executing any task or reading/writing remote or local pass caches.
- Factor the key-material construction in `digestOf` (`packages/cli/src/test.ts:912-934`) into a shared helper so normal caching and `--explain-key` hash the exact same material with byte-identical final digests.
- For each selected cache group/unit of `<task>`, print the final cache digest (and per-crate `cacheKey` for Cargo batches) alongside a stable SHA-256 hash (`digest(...)` in `packages/cli/src/task-cache.ts`) for each key field: `version`, `system`, `cpu`, `shell`, `run`, `environment`, `variables`, `cargoConfig`, `junit`, `metrics`, `unit`, `files`, and `after`.
- For fields that commonly diverge across hosts—keyed `variables` (`packages/cli/src/test.ts:398-416`) and discovered `cargoConfig` entries (`packages/cli/src/task-cache.ts:148`)—also support pinning the divergence to a variable name or config provenance label with a hash of its value, while never printing raw variable values, config text, or file contents.
- Fail loudly on an unknown task name. When `<task>` is uncached (for example `cache = false`, `nix = false`, dirty submodule, Cargo lockfile override, or an uncached `after` prerequisite), report the exact `uncached` reason cleanly without running the task.
- Update `quest test --help` in `packages/cli/src/main.ts` and the task-cache documentation in `README.md` to match.
- Tests (`test/test.test.ts` / `test/task-cache.test.ts`):
  - `--explain-key <task>` does not run the task's command, and its reported digest matches the digest recorded by a real cached run.
  - Changing a single input (such as a keyed environment variable, `.cargo/config.toml`, or a tracked input file) changes only that field's hash and the overall digest, and stdout/stderr never contain the raw value.
  - Workspace tasks honor unit selection (`--unit`), uncached tasks report why they are uncached, and unknown tasks exit non-zero.

## Closes

- [#2286](https://github.com/kixel-ai/quest/issues/2286)
