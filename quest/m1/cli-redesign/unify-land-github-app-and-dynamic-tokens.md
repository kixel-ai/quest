# [S] Unify quest-land GitHub App auth onto protocol/github-app and dynamic GitHub tokens

## Goal

Eliminate `packages/land`'s hand-rolled GitHub App JWT signing, clock-skew retry, and `"Bearer quest-api"` `fetch`-interception hack by supporting dynamic token providers on `GitHubDependencies` (`packages/github/src/client.ts`) and routing `packages/land/src/land-daemon.ts` through `@kixel-ai/quest-protocol/github-app`.

Non-goals: changing `quest-land`'s repository-scoped installation token permissions, changing rate-limit backoff thresholds in `activePollDelay()`, or modifying `packages/server` or `packages/cache` App clients.

## Plan

- **Support dynamic tokens, stable ETag cache identity, and rate-limit observation on `GitHubDependencies` (`packages/github/src/client.ts`)**:
  - Generalize `GitHubDependencies.token` from `string` to `string | (() => Promise<string>)` and allow optional `invalidateToken?: (rejected: string) => void` (matching the existing dynamic credential contract on `GitHubReadDependencies`), `cacheIdentity?: string`, and `onRateLimit?: (headers: Headers) => void`.
  - Update `reading(deps)` to forward `cacheIdentity` alongside `readToken` and `invalidateToken`, and update `GitHub` (`packages/github/src/client.ts`) so write clients resolve dynamic tokens and retry once after `invalidateToken` on HTTP 401 through the exact same mechanism `GitHubReader` already uses, without weakening the compile-time distinction between `GitHubReadDependencies` (`readToken`) and `GitHubDependencies` (`token`).
- **Replace `appRequest()` and `installationToken()` with `@kixel-ai/quest-protocol/github-app` (`packages/land/src/land-daemon.ts`)**:
  - Cache a `githubApp({ id, pem, userAgent: "quest", fetch: deps.fetch, now: deps.now })` instance per `(appId, keyPath)` instead of re-reading `keyPath()` from disk and manually signing RS256 JWTs in `appRequest()`.
  - Implement `installationToken()` using `app.request()` / `app.jwt()` so PKCS#1 parsing, RS256 signing, and 401 clock-skew retry come from `@kixel-ai/quest-protocol/github-app` while preserving `PermissionRefused` on HTTP 422 and `GitHubOutage` on network failures, HTTP 429, and 5xx responses.
  - Delete `appRequest()` and its manual `createSign("RSA-SHA256")` and `clockOffset` retry code.
- **Delete the `"Bearer quest-api"` sentinel `fetch` wrapper in `apiDependencies()` (`packages/land/src/land-daemon.ts`)**:
  - Return a `GitHubDependencies` whose `token` closure refreshes the cached installation token before expiry, whose `invalidateToken` clears the cached entry on 401, whose `cacheIdentity` is a stable per-scope identifier (preserving ETag 304 cache hits across 50-minute token rotations instead of keying the cache on each rotated token string), and whose `onRateLimit` feeds `recordRateLimit(limits, headers)`, leaving `deps.fetch` unwrapped.
  - Verify per-merge PR-scoped tokens (which construct their own `GitHubDependencies` with a fresh static token) continue to bypass the cached queue token without header string-matching.
- **Verification**:
  - Add/update tests in `packages/github/test/` for dynamic `GitHubDependencies.token` 401 invalidation/retry, `reading()` forwarding `cacheIdentity` across token rotations, and `onRateLimit` callback invocation, and in `packages/land/test/` for `installationToken()` (422 -> `PermissionRefused`, 429/5xx -> `GitHubOutage`, clock-skew retry) and `apiDependencies()` refresh/401-rotation/ETag-key stability without sentinel headers.
  - Run `just check` and `just test`.

## Related

- [Split core into manifest and decouple land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - further decouples `packages/land` from `@kixel-ai/quest-cli`
