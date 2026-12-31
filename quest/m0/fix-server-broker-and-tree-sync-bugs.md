# [S] Fix server read-token broker, tree-sync blocking, and dashboard escaping bugs

## Goal

Fix the verified server and dashboard bugs in `packages/server/`: multi-App `read-token-pool` spurious 429/503 responses and skipped REST core exhaustion confirmation, `readWithApp()` uncoalesced extra-App mints, `tree-sync-worker` stale installation tokens / missing immediate wake / 72h head-of-line blocking on permanent errors, `tree.ts` SQL interpolation & UTC date parsing, `auth.ts` 16-digit ID precision, `webhook.ts` org-only `ACCESS_EVENTS`, and `models-spend.js` post-escape HTML truncation.

Non-goals: decomposing `server/health.ts` and adding full auth-matrix/cross-month property suites (tracked in `/quest/m1/split-telemetry-sender-and-server-health.md`), or distinguishing actively bisecting merge queues in `/api/health` (`#3009`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ isolate `packages/server/` runtime bug fixes into a focused `[S]` quest so broker, tree-sync, and dashboard fixes land independently of CLI telemetry changes (rejected: bundling server and CLI telemetry fixes in one PR).

- **Read-token broker & GitHub App client (`packages/server/src/shared/read-token-pool.ts`, `packages/server/src/shared/github.ts`):**
  - In `read-token-pool.ts:370-467` (`readToken`), fall back to an eligible `replacement` token whenever all other covering Apps are rate-limited or transiently unavailable (regardless of `covering > 1`) instead of throwing spurious 429/503 while a healthy App is in rejection cooldown.
  - In `read-token-pool.ts:328-331,393-399`, confirm REST `core` exhaustion via `/rate_limit` even when `graphql` is already cooled down on that installation so `canPush` fails over immediately.
  - In `github.ts:127-143` (`readWithApp`), wrap extra read Apps in `flights(...)` single-flighting and re-check whether another request already refreshed the token on 401 (matching `readAs()`).
- **Tree-sync worker & storage (`packages/server/src/shared/tree-sync-worker.ts`, `packages/server/src/main.ts`, `packages/server/src/shared/tree.ts`):**
  - Retry 404/403 once with `gh.token(row.installation, true)` (`fresh = true`) so newly created or transferred repos sync immediately instead of failing until token expiry.
  - Call `treeSync.schedule()` from `enqueue()` (`tree-sync-worker.ts:98` / `main.ts:213`) so default-branch pushes sync immediately instead of waiting 0–30s.
  - Separate deterministic errors (malformed `flake.lock` / missing `locked`, file > `TREE_FILE_LIMIT`, GC'd commit 404 after fresh token) from transient errors: dead-letter permanent errors without head-of-line blocking newer pushes or holding `/api/health` at 503 for 72h.
  - Parameterize `commit` (`{commit:String}`) and parse `pushed_at` in UTC in `packages/server/src/shared/tree.ts:183,209`.
- **Auth, webhooks, SQL array params, and dashboard escaping (`packages/server/`):**
  - In `dashboards/ui/models-spend.js:244`, slice PR titles *before* HTML-escaping (`e((x.t || "").slice(0, 56))`); add security headers to 400 responses in `dashboards/server.ts:196,199` and validate `https://` or `/` schemes in `dashboards/ui/display.js:17`.
  - Bound `auth.ts:63` (`githubId`) to 15 digits (safe integer), handle org-only `ACCESS_EVENTS` in `webhook.ts:262-291`, and route `Array(String)` ClickHouse param formatting (`endpoints/task-cache.ts:29`, `health.ts:471,616,919`, `dashboards/server.ts:69`) through one escaped helper.
- **Proof & verification:**
  - Add tests for `readTokenPool` (`covering >= 2` rejection cooldown, sequential GraphQL→core exhaustion, `readWithApp` coalescing), `treeSyncQueue` (fresh token on new repo, immediate wake, dead-lettering permanent errors), `models-spend.js` entity slicing, and org-only `ACCESS_EVENTS`.
  - Run `just gate`.
