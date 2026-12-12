# [S] Bounded retries on transient B2 read refusals in Nix cache Worker

## Goal

Retry transient Backblaze B2 failures (thrown fetch errors, `429`, `500`, `502`, `503`, `504`) on initial Nix substitution reads in `packages/cache/src/nix.ts` within a bounded cross-bucket attempt/time budget so transient B2 throttling does not answer Nix `503`, disable the substituter, and trigger multi-hour local fallback rebuilds.

Non-goals: retrying definite misses (`404`) or auth denials (`401`/`403`), multiplying retries inside background edge fills (`keep()`) or ranged body stream resumes (`resume()`), or changing push retry behavior from `#1701`.

## Plan

Verified in code (`packages/cache/src/nix.ts:164-193`, `packages/cache/src/b2.ts:10-40`): `serve()` issues a single unretried `source.reader.fetch(url)` (`retries: 0`) and immediately flags `failed = true` -> `503 Storage is unavailable` on any thrown error or `429`/`5xx`, while `#1701` wrapped only `push()` with `retrying()`. Note that `nix.ts:186-187` already logs `Nix cache read unavailable: ${source.name}/${key} answered ${status}` with the sanitized S3 error code.

Implementation:
1. **Confirm upstream refusal codes in Workers Logs:** inspect logged `Nix cache read unavailable` entries (if still in retention) to confirm whether cold private prebuild 503s were B2 `429`/`503` vs Worker subrequest limits, and ensure refusal logs retain sanitized upstream status, bucket class, and operation.
2. **Bounded initial-read retry budget (`packages/cache/src/nix.ts`, `packages/cache/src/b2.ts`):**
   - Retry only the initial B2 read in `serve()` on thrown fetch errors, `429`, and `5xx` (`500`/`502`/`503`/`504`), sharing retry backoff/jitter helpers with `b2.ts` rather than wrapping `source.reader` globally (leaving `keep()` edge fills and `resume()`'s `RESUMES = 5` budget separate so retries never multiply).
   - Enforce a bounded total attempt and wall-time budget across bucket fallbacks (`[...privateBuckets, public-release, public-ci]`), honoring `Retry-After` capped within the remaining budget so a single Nix request never stalls unboundedly or amplifies load during B2 throttling.
   - Never retry `404` or `401`/`403`. When retries exhaust after transient failures and no bucket serves the object, return `503 Storage is unavailable` (never `404`).
3. **Verification (`packages/cache/test/cache.test.ts`):**
   - Replace the existing assertion that reads outside a push are never retried with tests covering: transient recovery on retry, a later bucket hit after earlier failures, all definite misses (`404`), `Retry-After` honoring/capping, no retries on `403`/`404`, separate `resume()`/`keep()` budgets, and budget exhaustion returning `503`.
   - Measure retry off vs on under mixed cold load for upstream request count, tail latency, and Nix fallback count once deployed.

## Closes

- [#1902](https://github.com/kixel-ai/quest/issues/1902)

## Related

- [Investigate and fix Nix cache cold publish failures](/quest/m1/nix-cold-publish.md) - tracks transient B2 push failures (`#1701`)
