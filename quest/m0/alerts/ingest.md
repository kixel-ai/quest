# [M] Structured alert ingestion, scoped keys, and deduplication

## Goal

`kixel.quest` accepts structured operational alerts at `POST /alerts` authenticated by per-source repo-scoped ingest keys minted and revocable in the operator UI, appends every alert hit and lifecycle state change to the immutable R2 raw log, and deduplicates repeated hits by `(repository, source, fingerprint)` into one open incident in that repository's `Repository` Durable Object SQLite (keeping only global routing lookups in D1, aligned with [d1-exit](/quest/m0/d1-exit/README.md)). Rebuilding derived views from R2 (`just rebuild`) preserves exact incident IDs and full incident state.

Non-goals: accepting Discord-formatted webhook payloads as an ingest shim, switching `reportRequest` (`packages/web/src/alert.ts`) off `Pager` DO before a forwarder exists (handled by [alert visibility and Discord forwarding](/quest/m0/alerts/visibility.md)), dispatching agents (covered by [alert triage](/quest/m1/alert-triage.md)), or sending outbound Discord/push notifications (covered by [visibility](/quest/m0/alerts/visibility.md) and [Web Push](/quest/m1/web-push.md)).

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Structured `POST /alerts` JSON schema only, shared in `packages/core` so senders and Worker share one strict contract (rejected: a Discord-webhook-compatible shim endpoint).
- ✅ Per-source repo-scoped ingest keys minted in `kixel.quest` settings UI, each bound to one `(repository_id, source)` with `alerts:write` only (rejected: a single org-wide `ALERT_INGEST_SECRET`).

Implementation notes:

- **Wire contract (`packages/core`):** define and strictly parse `AlertEvent`:
  - `source` (optional; rejected with `400` if present and disagreeing with the key's bound source, otherwise filled from the key)
  - `env` (short label such as `prod`, `staging`, `host`, `ci`)
  - `severity`: `"critical" | "warning" | "info"`
  - `fingerprint`: stable caller dedup key (`1..200` chars)
  - `title`: one-line summary (`1..200` chars)
  - `detail`: bounded log/error text (reject oversized payloads at the request boundary, e.g. 64 KiB total body, and truncate stored sample snippets cleanly)
  - optional `url` (`https://` only), optional `occurred_at` (ISO 8601 UTC), optional `metadata` (small flat string map)
  - Treat all network input as hostile: strict field validation, exact-key check, bounded body size, and per-key rate limiting so a misbehaving sender cannot exhaust storage.
- **Server-side fingerprint isolation (no delimiter ambiguity):**
  - Never dedup raw caller fingerprints across sources or join components with an ambiguous delimiter. Store `(namespace, source, fingerprint)` as separate key columns on the incident row (with `namespace = 'ext'` and `source` set server-side from the key's authenticated source for `POST /alerts`, and reserved built-in namespaces `'ci'`, `'nightly'`, `'deploy'`, `'worker'`, `'settings'` that external keys cannot write to). This guarantees `source="probe:prod", fingerprint="healthcheck"` and `source="probe", fingerprint="prod:healthcheck"` never collide, a staging key cannot attach to or be muted by a production incident, and external keys cannot collide with built-in producers.
- **Storage layout (`Repository` DO SQLite + global D1 routing only):**
  - Keep per-repository alert state (`alerts` incidents, hit counts, bounded recent samples, lifecycle status, linked PR/quest/prompt) inside each repository's `Repository` Durable Object SQLite (`packages/web/src/store.ts`), never as a repository-keyed D1 table (matching [d1-exit](/quest/m0/d1-exit/README.md)).
  - Keep only global lookup tables in D1 (like `record_tokens` and `session_owners`):
    - `alert_keys`: `id`, `token_hash` (SHA-256), `repository_id`, `source`, `label`, `created_by`, `created_at`, `revoked_at`, `last_used_at` for authenticating `POST /alerts` and routing to the bound `Repository` DO.
    - `alert_routes`: `alert_id -> repository_id` so `GET /a/<id>` routes straight to the owning `Repository` DO without scanning every repository.
  - Mint keys from the signed-in operator settings UI (showing the raw secret once, prefixed e.g. `kq_alert_...`), scoped strictly to `POST /alerts` for the bound `(repository_id, source)` and never accepted on any read, proxy, or GitHub endpoint. Revoking a key immediately rejects subsequent `POST /alerts` calls with `401`.
- **Raw log & deterministic R2 rebuild (`packages/web/src/raw.ts`):**
  - Append EVERY alert hit AND lifecycle transition as an immutable entry in the R2 alerts log stream (including `alert.hit` from `POST /alerts` and built-in emitters, `alert.resolve`, `alert.mute`, `alert.reopen`, and `alert.link`, carrying the assigned `alert_id`).
  - `Repository` DO derives its `alerts` table (with a partial unique index `UNIQUE (namespace, source, fingerprint) WHERE status != 'resolved'`) from these events, and `just rebuild` replays the entire alerts stream into each `Repository` DO and `alert_routes` in D1 so rebuilds preserve exact `alert_id`s, muted/resolved/linked states, and built-in CI incidents.
  - A repeat hit against an open incident increments `hit_count`, updates `last_seen_at`, raises `severity` if the new hit is higher, and retains a bounded ring of the latest N (e.g. 5) log samples/timestamps. A hit matching a previously `resolved` incident reopens it (recording a reopen/hit entry).
- **Self-monitoring safety:**
  - Leave `reportRequest` (`packages/web/src/alert.ts`) paging through `Pager` DO untouched in this quest so unhandled route errors never go silent before [visibility](/quest/m0/alerts/visibility.md) ships Discord forwarding; `Pager` DO's direct-to-Discord bypass for D1 overloads (`overloaded()`) always stays independent of alert storage.

Tests: valid `POST /alerts` with a repo-scoped key creates an open incident in the bound `Repository` DO, records `alert_routes` in D1, and appends to R2; a second post with the same source and fingerprint increments `hit_count` and keeps one open incident while capping stored samples; two keys bound to different sources in the same repo posting the same raw fingerprint (as well as delimiter-collision pairs like `source="probe:prod", fingerprint="healthcheck"` vs `source="probe", fingerprint="prod:healthcheck"`) create distinct incidents; a revoked key or key used on non-alert routes is rejected with `401`/`403`; oversized or malformed payloads fail with `400`; `just rebuild` replays hit, mute, resolve, link, and built-in incident entries from R2 and preserves exact incident IDs and final states; and `reportRequest` / D1 overloads continue paging `Pager` DO without silent drops.

## Related

- [Keep only global state in D1](/quest/m0/d1-exit/README.md) - Repository DO storage model and global-only D1 rule
