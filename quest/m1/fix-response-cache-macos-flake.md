# [S] Fix macOS arm64 response-cache SQLite WAL concurrency flake

## Goal

Capture child exit codes and stderr on failure in the 4-process SQLite response-cache test (`packages/cli/test/response-cache.test.ts`), then reproduce and fix the underlying macOS arm64 concurrent-init/WAL failure in `packages/cli/src/sys/disk-cache.ts` without loosening assertions, serializing children, or adding sleeps or retries.

Non-goals: weakening concurrency coverage, raising `PRAGMA busy_timeout`, or adding retry loops around test children.

## Plan

- **Capture child diagnostics (`packages/cli/test/response-cache.test.ts:424-456`)**:
  - Replace `{ stdio: "inherit" }` in the 4-process WAL test with piped stderr capture so non-zero child exits report the exact exit code and SQLite error even under `--tail 80`.
- **Reproduce and diagnose on macOS arm64 (`packages/cli/src/sys/disk-cache.ts:49-165`, `packages/cli/src/sys/state-io.ts:91-109`)**:
  - Reproduce the failure observed after [#2793](https://github.com/kixel-ai/quest/pull/2793) (`c0c28113d`), where a child exited non-zero in `229.86ms` (well below `PRAGMA busy_timeout = 5000`).
  - Inspect concurrent initialization (`initialize()`, `PRAGMA journal_mode = WAL`, `chmodSync`, and the `lockedSync` fallback in `packages/cli/src/sys/disk-cache.ts:49-165` and `packages/cli/src/sys/state-io.ts:91-109`) to identify why concurrent cold-start WAL setup fails fast on macOS arm64.
- **Fix root cause and verify**:
  - Fix the underlying concurrency defect in `packages/cli/src/sys/disk-cache.ts` without serializing the test children, loosening assertions, or adding sleeps or retries.
  - Verify repeated runs of `packages/cli/test/response-cache.test.ts` pass cleanly on macOS arm64, and run `just check` and `just test`.

## Hosts

- macos - reproduce and verify the macOS arm64 SQLite WAL concurrency failure

## Closes

- [#2798](https://github.com/kixel-ai/quest/issues/2798)
