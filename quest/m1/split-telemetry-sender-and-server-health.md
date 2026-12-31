# [M] Decompose telemetry/send.ts and server/health.ts and add server proof suites

## Goal

Decompose the two largest telemetry/server monoliths—`packages/cli/src/telemetry/send.ts` (1,434 LOC) and `packages/server/src/health.ts` (1,270 LOC)—consolidate duplicated ClickHouse repository-naming and spend-scaling SQL, fix the remaining `/api/health` threshold/bound issues, and add mechanical proof suites covering server auth boundaries, cross-month ClickHouse ingest idempotency, and dashboard XSS escaping.

Non-goals: contracting retired host-metrics wire fields (`/quest/m1/slim-quest/slim-host-metrics-and-sender.md`), dropping `quest_snapshots` (`/quest/m1/drop-quest-snapshots.md`), or distinguishing actively bisecting merge queues in `/api/health` (`#3009`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ split `send.ts` and `health.ts`, deduplicate drift-prone SQL fragments, and mechanically prove every server auth boundary, ClickHouse redelivery invariant, and UI renderer (rejected: leaving 1,200+ LOC god-files and spot-checked auth tests in place).

- **Decompose `packages/cli/src/telemetry/send.ts` (1,434 LOC):**
  - Split into focused modules (`heartbeat.ts`, `repricing.ts`, `backoff.ts`, `context-scan.ts`, `uploader.ts`, `incident.ts`).
  - Attach each stop's own `groupId` directly to `QueuedStop` so cross-group moves (`pinnedGroups`) cannot pass the wrong outer group key into `forget`/`remember`/`clearBackoff`.
- **Decompose `packages/server/src/health.ts` (1,270 LOC) and consolidate duplicated SQL:**
  - Split `health.ts` into operational checks vs informational analytics with independent staleness configs—fixing `health.ts:1110-1111` (decoupling `treeSyncs` and `sessionAttribution` from `QUEST_QUEUE_STALL_MINUTES`), `health.ts:914` (adding `AND end <= cutoff` upper bound to `runawaySessions()`), and `health.ts:1018` (detecting refreshable materialized views stuck before their first successful refresh).
  - Deduplicate the open-PR spend CTE (`health.ts:699-725` vs `dashboards/pages/models-spend.ts:17-43`), the subscription spend-scaling formula (`scale = if(recorded > cost, cost / recorded, 1)` copied across 6 views/modules), and the repository display-name `multiIf` expression copied in 15+ views/pages into shared views/SQL helpers.
  - Ensure `session_attribution_refresh` (`migrations/0018_session_attribution.sql:23`) is verified exact under unmerged duplicate ClickHouse parts (`SETTINGS final = 1` or view-level `FINAL` assertion).
- **Add mechanical proof suites (`packages/server/test/`, `tests/e2e/`):**
  - **Exhaustive Auth/Method Boundary Matrix:** verify every server route (`/healthz`, `/api/health`, `/api/runaways`, `/api/query`, `/webhooks/github`, `/ingest/*`, all 10 `INGEST` kinds, `/dashboard/*`, `/reports/*`, static assets) × every credential class (none, query, ingest, broker, task-cache, GitHub OIDC JWT, Cloudflare Access JWT) × wrong HTTP method fails closed.
  - **Ingest Idempotency & Cross-Month Partition Properties:** verify arbitrary duplicate deliveries and out-of-order replays—including rows whose partition key spans a month boundary (`holds`, `sessions`)—converge identically across all `v_*`/`ui_*` views.
  - **Dashboard UI Escaping Fuzzer:** feed adversarial strings (`&<>"'`, >56-char HTML-heavy titles, `javascript:` URLs, unknown enum values) through every `dashboards/ui/*.js` renderer and assert zero unescaped HTML, zero truncated entities, and safe link schemes.
- **Verification:** `just gate` (including `test-server-packages` and `server-skew`).

## Required

- [Fix server read-token broker, tree-sync blocking, and dashboard escaping bugs](/quest/m0/fix-server-broker-and-tree-sync-bugs.md) - fixes live broker/tree-sync/dashboard bugs before splitting server health and adding proof suites
- [Fix CLI telemetry wedges, pr-state batching, and host-log bugs](/quest/m0/fix-cli-telemetry-wedges-and-pr-state.md) - fixes live `send.ts`/`host-logs.ts`/`pr-state.ts` bugs before decomposing `send.ts`

## Related

- [health: distinguish actively bisecting merge queues from stalled queued PRs](https://github.com/kixel-ai/quest/issues/3009) - complementary `/api/health` check change
