# [M] Evict stale GitHub read tokens on 401, fail fast on secondary rate limits, and clarify forge errors

## Goal

Stop cached GitHub App read tokens from causing 55-minute 401 blackouts after revocation, stop secondary rate limits from stalling one-shot CLI commands for up to 63 minutes under `quota: "fail"`, close missing timeout/retry gaps in `packages/github`, and name the active credential source and server error details whenever a GitHub or token-broker request fails.

Non-goals: changing the `0`/`1`/`2`/`3` exit-code contract or `--json` error envelope (owned by [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md)), or changing server-side token minting (owned by [Harden kixel.quest graceful shutdown, broker single-flight, ClickHouse write timeouts, and health](/quest/m0/reliability/server-drain-broker-and-health.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit; App read-token caching introduced in [#2472](https://github.com/kixel-ai/quest/pull/2472)): ✅ fix cached App-token 401 blackouts, secondary rate-limit stalls, forge client timeout/retry gaps, and opaque GitHub/broker error diagnostics in `m0` ahead of `cli-redesign` (rejected: leaving cached 401 recovery or rate-limit fail-fast behind `cli-redesign`).

Implementation:

- **Auto-evict & retry cached App read tokens on HTTP 401 (`packages/cli/src/pr/read-token.ts`, `packages/cli/src/commands/cli.ts`, `packages/github/src/client.ts`)**:
  - Give `readTokenResolver` an explicit `invalidate(repository)` hook that evicts both the in-memory memo and the on-disk `~/.cache/quest/github-read-tokens/*.json` entry, and give `404` broker misses a bounded TTL instead of caching `null` for the process lifetime.
  - When `GitHubReader.send()` hits HTTP 401 using a dynamic `readToken`, call the invalidation hook once, obtain a fresh token (re-minting locally or requesting a fresh token from the broker with the rejected token's digest so the server bypasses its stale cache; if the broker/local App fails or returns the identical rejected token, fall back immediately to the personal token), and retry the GET once before failing.
  - Share one `diskResponseCache(responseCacheDirectory())` instance across `readDeps()` calls in `packages/cli/src/pr/github.ts` instead of creating a new cache per call.
- **Honor `quota: "fail"` on secondary rate limits (`packages/github/src/client.ts`)**:
  - Update `waitOut()` so `quota === "fail"` fails fast on secondary rate limits (`Retry-After` and HTTP 200 GraphQL `RATE_LIMITED` without `x-ratelimit-remaining: 0`) whenever the required delay exceeds a short threshold (15s) or after one short retry, instead of backing off `60s * 2^limits` up to 63 minutes.
  - Throw a typed rate-limit error carrying `limitKind: "primary" | "secondary" | "graphql"` and `retryAfterSeconds` so callers and future `--json` envelopes can report exact retry timing.
- **Close forge retry & timeout gaps (`packages/github/src/client.ts`)**:
  - Bound `GitHubReader.download()`'s storage `fetch(location)` with the remaining deadline / timeout signal and retry transient 5xx/dropped storage responses with bounded backoff.
  - Extend `GitHub.mutationRepeat()` beyond `pullRequestId`-keyed mutations to confirm and retry `resolveReviewThread`, `dequeuePullRequest`, and `addPullRequestReviewThreadReply` on transient 5xx/dropped connections.
- **Actionable forge & broker error diagnostics (`packages/github/src/client.ts`, `packages/cli/src/pr/github.ts`, `packages/cli/src/pr/read-token.ts`, `packages/cli/src/telemetry/tokens.ts`)**:
  - Attach `credentialSource` (`env:GH_TOKEN`, `env:GITHUB_TOKEN`, `gh_cli`, `direct_read_token`, `local_app_cached`, `local_app_fresh`, `broker_app_cached`, `broker_app_fresh`) to GitHub read/write clients and include it in 401/403/404 error messages.
  - In `gitHubToken()`, include the sanitized `gh auth token` failure reason (`ENOENT` or stderr line) instead of hiding it behind a generic login prompt.
  - In `read-token.ts` and `telemetry/tokens.ts`, read and include a bounded snippet of non-2xx JSON/text error bodies instead of cancelling them.
  - Include endpoint/operation and field context in `packages/github/src/client.ts` shape validators (`object()`, `array()`, `string()`).
- **Tests**: unit tests in `packages/github/test/` and `packages/cli/test/` covering 401 cache eviction + personal fallback, secondary rate-limit fail-fast under `quota: "fail"`, `download()` timeout/5xx retry, `resolveReviewThread`/`dequeuePullRequest` 5xx confirmation, `credentialSource` reporting, and non-2xx broker body diagnostics.

## Related

- [Harden kixel.quest graceful shutdown, broker single-flight, ClickHouse write timeouts, and health](/quest/m0/reliability/server-drain-broker-and-health.md) - server-side broker single-flight and 401 refresh
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - consumes typed error metadata in `--json` error envelopes
