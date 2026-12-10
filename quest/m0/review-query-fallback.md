# [S] Fall back gracefully when quest review cannot reach /api/query

## Goal

Make `quest review` degrade gracefully when `https://kixel.quest/api/query` returns HTTP 5xx (such as 502, 503, or Cloudflare 530 during a visibility-server reboot or tunnel outage) or is unreachable (network error or timeout): emit a clear warning on stderr and fall back to the invoking session's local transcript model (`latestModel`) plus any `Implementer:` models recorded in the PR body's `## Models` section (`pullModels`), instead of hard-crashing every fleetwide review until the server returns.

Non-goals: swallowing HTTP 4xx auth/configuration errors (`400`, `401`, `403`, malformed responses, or missing/invalid `query.json` / `QUEST_QUERY_TOKEN` config), making standalone `quest query` swallow server errors, or suppressing post-review recording failures (`POST /ingest/reviews`, which already preserves saved rounds and reports recording status).

## Plan

Decided 2026-12-10 (maintainer, after Round 1 review hit HTTP 530 during a visibility-server outage):

- ✅ **Degrade writer lookup on transient `/api/query` 5xx/unreachable outages:** `quest review` must not crash fleetwide before seating reviewers just because `/api/query` is temporarily returning 5xx or unreachable. Warn clearly and fall back to PR `## Models` plus the local session transcript so reviews continue with accurate writer-model floors, while keeping HTTP 4xx/config errors failing loud.

Implementation design (`packages/cli/src/query.ts`, `packages/cli/src/writers.ts`, `packages/cli/src/review.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **Distinguish transient server/network failures in `query()` (`packages/cli/src/query.ts`):**
   - Throw a typed error (or attach a structured `transient: boolean` / `status?: number` field on the thrown `QueryError`) when `fetch` fails with a network/timeout error or the server responds with HTTP `500..599`, distinct from HTTP `400..499` (bad SQL, invalid/revoked token, forbidden) and local configuration errors.
2. **Fallback writer discovery in `quest review` (`packages/cli/src/writers.ts`, `packages/cli/src/review.ts`, `packages/cli/src/main.ts`):**
   - Today `packages/cli/src/review.ts:3852-3853` calls `deps.writers?.(pull)` (`knownWriters()` in `packages/cli/src/writers.ts:131-145`), which calls `readPullWriters()` -> `query()` unconditionally when `queryConfigured(env)` is true and crashes `quest review` on any 5xx/network failure.
   - When `readPullWriters()` fails with a transient 5xx or unreachable/timeout error inside `quest review`'s writer lookup:
     - Log a concise warning to stderr naming the endpoint and HTTP status or network error, noting that writer lookup fell back to the local transcript and PR `## Models`.
     - Keep `latestModel(turn, deps)` from the invoking session transcript, and combine it with every valid `Implementer:` model (mapped through `canonicalModel()`) parsed from the PR body's `## Models` section (`pullModels`, reusing the `record` already fetched at `packages/cli/src/review.ts:3849` or fetching `deps.models?.(root, baseRef, branch)` when `--size` skipped the earlier read).
     - Continue seating reviewers with that fallback writer list via `authored(options, writers)`.
   - Keep HTTP 4xx errors (`400`, `401`, `403`), malformed JSON/row parse errors, and local `query.json` syntax errors failing loud so broken credentials or schema mismatches are never hidden.
3. **Documentation and verification (`packages/cli/src/main.ts`, `README.md`, `test/`):**
   - Update `quest review --help` (`packages/cli/src/main.ts:2644`) and `README.md` concisely to note the 5xx/unreachable fallback to PR `## Models` and local transcript.
   - Add unit tests in `test/writers.test.ts` and `test/review-*.test.ts` covering:
     - `/api/query` returning HTTP 503 or 530 logs a warning and falls back to local transcript + PR `## Models` `Implementer:` models (including when `--size` is passed);
     - `/api/query` throwing a network error or timeout logs a warning and falls back identically;
     - `/api/query` returning HTTP 401/403/400 or malformed NDJSON still throws and fails loud;
     - Healthy `/api/query` behavior remains unchanged.
