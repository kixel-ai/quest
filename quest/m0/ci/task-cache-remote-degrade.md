# [S] Degrade remote task-cache transport, timeout, and 5xx errors to fallback or miss

## Goal

Degrade transport errors, timeouts, and HTTP `5xx` responses on any configured remote task-cache endpoint (`QUEST_TASK_CACHE_URL`, `QUEST_TASK_CACHE_FALLBACK_URL`, or default `https://kixel.quest`) to fallback lookup or a local cache miss/warning—circuit-breaking a failing endpoint for the remainder of the `quest test` invocation and still persisting local disk passes on upload failure—while keeping URL/token validation, `401`/`403` auth errors, and storage-URL escape checks fail-loud.

Non-goals: masking invalid URLs, malformed tokens, `401`/`403` auth/permission denials, or storage-URL security checks; changing local disk cache semantics; or retrying a circuit-broken endpoint on later batches within the same `quest test` run.

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1929`): ✅ flip the fail-loud contract for transport, timeout, and `5xx` errors on all remote task-cache endpoints (primary, fallback, and default `https://kixel.quest`) to degrade to fallback or local miss with per-run circuit breaking and local disk writes preserved on upload failure, keeping auth/config errors loud (rejected: degrading primary `QUEST_TASK_CACHE_URL` only; keeping configured remote endpoints fail-loud).

Verified in code (`packages/cli/src/task-cache-remote.ts:144-146,281-285,342-349,391,418-443`, `packages/cli/src/test.ts:1105-1126`, `test/test.test.ts:3620-3632,3885-3948`): today `send()`, `receive()`, `lookup()`, `download()`, and `upload()` throw on connection errors, timeouts (`RESPONSE_TIMEOUT`), and `5xx`, aborting `quest test` before `fallback.lookup()` runs and (in `publishPass()`) before `cache.set()` writes the local disk pass.

Implementation (`packages/cli/src/task-cache-remote.ts`, `packages/cli/src/test.ts`, `test/test.test.ts`):
1. **Classify degradable vs loud errors (`packages/cli/src/task-cache-remote.ts`):**
   - Degrade transport errors, timeouts, and HTTP `5xx` on lookup, download, and upload.
   - Keep loud: URL/token validation (`endpoint()`, `bearerToken()`), Actions OIDC configuration errors, HTTP `401`/`403` (outside Kixel Quest's existing public-allowlist JSON 403/404), other non-404 `4xx`, and storage-URL escape rejections (`task-cache-remote.ts:272-277`).
2. **Fallback and per-invocation circuit breaker:**
   - When primary `QUEST_TASK_CACHE_URL` hits a degradable error on lookup or download, log one clear warning to stderr, trip primary's circuit breaker for the remainder of the `quest test` run (avoiding repeated 30 s timeouts across batches and uploads), and fall through to `QUEST_TASK_CACHE_FALLBACK_URL` when configured.
   - When fallback (or a sole remote endpoint) hits a degradable error, log one clear warning, trip its circuit breaker for the run, and return cache misses so tasks run locally.
3. **Upload degradation & local disk persistence (`packages/cli/src/test.ts`):**
   - In `publishPass()`, persist the pass to local disk (`cache.set()`) even if remote upload degrades, and turn remote upload transport/timeout/`5xx` errors into a single stderr warning without failing an otherwise passing `quest test` run.
4. **Verification (`test/test.test.ts`):**
   - Update the existing fail-loud tests (`:3620-3632`, `:3885-3948`) to verify:
     - primary `502`/`503`/transport failure falls back to `QUEST_TASK_CACHE_FALLBACK_URL` (both hit and miss) and skips primary on subsequent batches in the same run;
     - all configured endpoints unavailable degrades cleanly to local execution with one warning per failed endpoint;
     - upload `502`/transport failure warns without failing `quest test` and still writes the local disk cache;
     - `401`/`403`, invalid URL/token, plain public HTTP, and storage-URL escape errors still fail loud.

## Closes

- [#1929](https://github.com/kixel-ai/quest/issues/1929)
