# [M] Structured alert ingestion, scoped keys, and deduplication

## Goal

`kixel.quest` accepts structured operational alerts at `POST /alerts` authenticated by per-source repo-scoped ingest keys minted and revocable in the operator UI, stores every raw event in R2, deduplicates repeated hits by `(repository, fingerprint)` into one open incident in D1 with bounded recent samples, and records `kixel.quest`'s own recoverable route errors into the same store while preserving `Pager` DO's direct-to-Discord bypass for D1 overloads and broken-ingest outages.

Non-goals: accepting Discord-formatted webhook payloads as an ingest shim, dispatching agents (covered by [alert triage](/quest/m1/alert-triage.md)), or sending outbound Discord/push notifications (covered by [alert visibility and Discord forwarding](/quest/m0/alerts/visibility.md)).

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Structured `POST /alerts` JSON schema only, shared in `packages/core` so senders and Worker share one strict contract (rejected: a Discord-webhook-compatible shim endpoint).
- ✅ Per-source repo-scoped ingest keys minted in `kixel.quest` settings UI, each bound to one `(repository_id, source)` with `alerts:write` only (rejected: a single org-wide `ALERT_INGEST_SECRET`).

Implementation notes:

- **Wire contract (`packages/core`):** define and strictly parse `AlertEvent`:
  - `source` (optional override rejected if it disagrees with the key's bound source, or omitted and filled from the key)
  - `env` (short label such as `prod`, `staging`, `host`, `ci`)
  - `severity`: `"critical" | "warning" | "info"`
  - `fingerprint`: stable dedup key (`1..200` chars)
  - `title`: one-line summary (`1..200` chars)
  - `detail`: bounded log/error text (reject oversized payloads at the request boundary, e.g. 64 KiB total body, and truncate stored sample snippets cleanly)
  - optional `url` (`https://` only), optional `occurred_at` (ISO 8601 UTC), optional `metadata` (small flat string map)
  - Treat all network input as hostile: strict field validation, exact-key check, bounded body size, and per-key rate limiting so a misbehaving sender cannot exhaust D1 or R2.
- **Scoped ingest keys:**
  - Add an `alert_keys` table storing `id`, `repository_id`, `source`, `label`, `token_hash` (SHA-256), `created_by`, `created_at`, `revoked_at`, `last_used_at`.
  - Mint keys from the signed-in operator settings UI (showing the raw secret once, prefixed e.g. `kq_alert_...`), scoped strictly to `POST /alerts` for the bound `(repository_id, source)` and never accepted on any read, proxy, or GitHub endpoint.
  - Revoking a key immediately rejects subsequent `POST /alerts` calls with `401`.
- **Raw log & deduplicated incident store:**
  - Append every accepted alert event to the immutable R2 raw log (`packages/web/src/raw.ts`) so D1 rebuilds (`just rebuild`) replay incidents deterministically.
  - Maintain `alerts` in D1 keyed by `id` (short stable ID for `/a/<id>`), with a partial unique constraint on open incidents `(repository_id, fingerprint)` where `status != 'resolved'`.
  - A repeat hit against an open incident increments `hit_count`, updates `last_seen_at`, raises `severity` if the new hit is higher, and retains a bounded ring of the latest N (e.g. 5) log samples/timestamps. A hit matching a previously `resolved` incident reopens it (or creates a fresh incident referencing the prior one) cleanly.
- **Self-monitoring (`packages/web/src/alert.ts`):**
  - Keep `Pager` DO's direct-to-Discord bypass untouched for D1 overloads (`overloaded()`) and when `POST /alerts` or alert storage itself throws.
  - For normal unhandled route errors (`reportRequest`), also record an incident against `kixel-ai/quest` when D1 is healthy, falling back strictly to `Pager` DO if recording fails.

Tests: valid `POST /alerts` with a repo-scoped key creates an open incident and appends to R2; a second post with the same `(repository, fingerprint)` increments `hit_count` and keeps one open incident while capping stored samples; a revoked key or key used on non-alert routes is rejected with `401`/`403`; oversized or malformed payloads fail with `400`; `just rebuild` reconstructs the `alerts` table from R2; `kixel.quest` route errors record an incident when D1 is healthy while D1 overload errors still page `Pager` DO without touching D1.
