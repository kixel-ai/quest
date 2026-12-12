# [S] Bounded retries on transient B2 read refusals in Nix cache Worker

## Goal

Retry transient Backblaze B2 failures (thrown fetch errors, `429`, `500`, `502`, `503`, `504`) on initial Nix substitution reads in `packages/cache/src/nix.ts` within a bounded cross-bucket attempt/time budget so transient B2 throttling does not answer Nix `503`, disable the substituter, and trigger multi-hour local fallback rebuilds.

Non-goals: retrying definite misses (`404`) or auth denials (`401`/`403`), multiplying retries inside background edge fills (`keep()`) or ranged body stream resumes (`resume()`), or changing push retry behavior from `#1701`.

## Plan

Verified in code (`packages/cache/src/nix.ts:164-193`, `packages/cache/src/b2.ts:10-40`): `serve()` issues a single unretried `source.reader.fetch(url)` (`retries: 0`) and immediately flags `failed = true` -> `503 Storage is unavailable` on any thrown error or `429`/`5xx`, because `#1701` (`b2.ts:24-27`, `nix-cold-publish.md:25`) deliberately kept Nix substitution reads unretried while wrapping `push()` with `retrying()` (`TRANSIENT = {429, 500, 503}`). Workers Logs evidence already recorded in [Verify cold Nix cache publishes after the B2 retry repair](/quest/m1/nix-cold-publish.md) shows B2 `503 ServiceUnavailable` and `500 InternalError` bursts hitting reads alongside pushes (with no `429` or `403`), and `nix.ts:186-187` already logs `Nix cache read unavailable: ${source.name}/${key} answered ${status}` with the sanitized S3 error code. This quest intentionally reverses `#1701`'s exclusion of initial substitution reads while keeping push retries untouched.

Implementation:
1. **Bounded initial-read retry budget (`packages/cache/src/nix.ts`, `packages/cache/src/b2.ts`):**
   - Keep `b2.ts`'s push `TRANSIENT = {429, 500, 503}` unchanged so push retry behavior does not silently widen.
   - Add a read-specific retry helper (sharing backoff/jitter helpers with `b2.ts`) used only on the initial B2 read in `serve()` for thrown fetch errors and status set `{429, 500, 502, 503, 504}`, without wrapping `source.reader` globally (leaving `keep()` edge fills and `resume()`'s `RESUMES = 5` budget separate so retries never multiply).
   - Enforce a bounded total attempt and wall-time budget across bucket fallbacks (`[...privateBuckets, public-release, public-ci]`), honoring `Retry-After` capped within the remaining budget so a single Nix request never stalls unboundedly or amplifies load during B2 throttling.
   - Never retry `404` or `401`/`403`. When retries exhaust after transient failures and no bucket serves the object, return `503 Storage is unavailable` (never `404`). Keep sanitized upstream status, bucket class, and operation in refusal logs.
2. **Verification (`packages/cache/test/cache.test.ts`):**
   - Replace the existing assertion that reads outside a push are never retried with tests covering: transient recovery on retry (including `502`/`504` and thrown fetch), a later bucket hit after earlier failures, all definite misses (`404`), `Retry-After` honoring/capping, no retries on `403`/`404`, separate `resume()`/`keep()` budgets, unchanged push `TRANSIENT` behavior, and budget exhaustion returning `503`.
   - Measure retry off vs on under mixed cold load for upstream request count, tail latency, and Nix fallback count once deployed.

## Closes

- [#1902](https://github.com/kixel-ai/quest/issues/1902)

## Related

- [Verify cold Nix cache publishes after the B2 retry repair](/quest/m1/nix-cold-publish.md) - tracks transient B2 push failures (`#1701`) and records B2 `500`/`503` read-burst evidence
