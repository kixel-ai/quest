# [S] Attribute anonymous task cache lookups in Cloudflare Workers Logs

## Goal

Document the intended anonymous public task-cache fallback and record a bounded, privacy-preserving caller class in Cloudflare Workers Logs on `POST /tasks/lookup`—pairing Worker-verified auth kind with an allowlisted CLI-declared anonymous caller class—so operators can diagnose anonymous public lookup traffic without changing `TaskCacheEvent`, migrating ClickHouse, exposing caller identities, or weakening `Unattributed` bucketing.

Non-goals: modifying `TaskCacheEvent` (`packages/protocol/src/task-cache.ts:135-143`), migrating ClickHouse `task_cache_events` or `ui_task_cache` (`packages/server/migrations/0001_schema.sql:86`, `packages/server/migrations/views/caches.sql:8-14`), weakening `UNATTRIBUTED` privacy bucketing (`packages/server/src/endpoints/task-cache.ts:18-77`), or changing self-hosted `quest cache serve`.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ Workers-Logs-only diagnostic + docs (`[S]`) — send a bounded `X-Quest-Cache-Caller` hint on anonymous public lookups and log it at the Worker edge alongside verified auth kind, avoiding a ClickHouse `SummingMergeTree` migration (rejected: full ClickHouse + dashboard attribution `[M]`, verified Worker auth-kind only `[S]`, close).

Implementation:

- **CLI anonymous caller hint (`packages/cli/src/ci/task-cache-remote.ts:272-302,381-425`)**:
  - In `server()` (`:381-405`), when targeting Kixel Quest (`kixel`, i.e. `at.base === ORIGIN`) and `auth === null` (the `chosen === "anonymous"` public fallback from `kixelCredential()`), attach `X-Quest-Cache-Caller` to `POST /tasks/lookup` requests with a bounded enum value:
    - `"fallback"` when `!primary` (hitting `fallback_url` after a primary self-hosted cache miss, such as fleet hosts configured with `task-cache.json` that do not set `QUEST_TASK_CACHE_TOKEN` in env),
    - `"gha-no-oidc"` when `primary` and `io.env.GITHUB_ACTIONS === "true"` (a GitHub Actions run without usable OIDC or `QUEST_TASK_CACHE_TOKEN`),
    - `"local"` otherwise (a direct local public checkout without `QUEST_TASK_CACHE_TOKEN`).
  - Omit `X-Quest-Cache-Caller` on all authenticated requests (`oidc`, `org`, `host`) and on non-Kixel endpoints.
- **Worker header forwarding & structured edge logging (`packages/cache/src/index.ts:20-35`, `packages/cache/src/tasks.ts:166-250`, `packages/cache/src/auth.ts:84-96`)**:
  - Update `serveSite()` (`packages/cache/src/index.ts:20-35`) to pass `request.headers.get("X-Quest-Cache-Caller") ?? undefined` to `tasks.lookup()` without changing `/mbx/credentials` or `/tasks/upload`.
  - In `tasks.lookup()` (`packages/cache/src/tasks.ts:214-248`), emit a structured Workers Log entry via `console.log(...)` (matching Cloudflare Workers Logs already enabled via `observability.logs.enabled: true` in `packages/cache/wrangler.jsonc:7`) containing only bounded, non-identifying fields:
    - `event: "task_cache_lookup"`
    - `auth_kind`: Worker-verified auth kind mapped from `Caller.kind` (`"job"` → `"oidc"`, `"reader"` → `"org"`, `"runner"` → `"runner"`, `"anonymous"` → `"anonymous"`).
    - `anonymous_caller`: populated only when `auth_kind === "anonymous"`, clamped through an explicit allowlist (`"gha-no-oidc" | "fallback" | "local"`), mapping missing/empty header to `"none"` and any unknown, malformed, or oversized header value to `"other"`—never echoing raw header values.
    - `allowed_org`: boolean from `allowedOwner(env, asked.repository) !== undefined` (`packages/cache/src/tasks.ts:173-175`).
    - `lookups`, `hits`, `misses`: numeric counts for the lookup (0 on denied/rate-limited lookups if logged there, or log on completed lookups and optionally note status/outcome).
    - Never log bearer tokens, client IPs, raw headers, repository secrets, or user identities.
  - Keep `reportLookup()` (`packages/cache/src/tasks.ts:126-143`) and `TaskCacheEvent` unchanged so `packages/server/src/endpoints/task-cache.ts:18-77` keeps `UNATTRIBUTED` bucketing intact.
- **Documentation (`docs/caching.md:300-358`, `packages/cache/README.md`)**:
  - Document the intended anonymous public fallback in `docs/caching.md` (including why `task-cache.json` hosts without `QUEST_TASK_CACHE_TOKEN` in env fall back anonymously to `https://kixel.quest` on public-repo misses) and the bounded `X-Quest-Cache-Caller` header.
  - Document in `packages/cache/README.md` (and briefly in `docs/caching.md`) the `task_cache_lookup` Workers Log event and how operators query Workers Logs by `auth_kind` and `anonymous_caller` to distinguish missing-OIDC Actions runs, `fallback_url` hosts, and local public checkouts.
- **Tests (`packages/cli/test/test-remote.test.ts`, `packages/cache/test/cache.test.ts`)**:
  - CLI tests covering each anonymous caller class (`gha-no-oidc`, `fallback`, `local`) on anonymous Kixel Quest lookups, and verifying `X-Quest-Cache-Caller` is omitted when authenticated (`oidc`, `org`) or targeting a non-Kixel server.
  - Worker tests covering verified `auth_kind` logging across `oidc`, `org`, `runner`, and `anonymous`, verifying `anonymous_caller` allowlist clamping (`"gha-no-oidc"`, `"fallback"`, `"local"`, missing → `"none"`, hostile/oversized/unknown → `"other"` with no raw value echoed), and confirming `anonymous_caller` is ignored/omitted for authenticated callers.
  - Run `just check` and `just test`.

## Closes

- [#2757](https://github.com/kixel-ai/quest/issues/2757)

## Related

- [Refuse anonymous public reads in quest cache serve when --read-token-file is set](/quest/m1/cache-serve-require-token-on-read-file.md) - companion anonymous-read policy on self-hosted `quest cache serve`
