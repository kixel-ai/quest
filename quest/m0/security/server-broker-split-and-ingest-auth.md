# [M] Split GitHub read-token broker auth and enforce writer checks across /ingest/*

## Goal

Separate GitHub App read-token brokering credentials (`~/.config/quest/github-broker.json` and `QUEST_GITHUB_BROKER_TOKENS` on `kixel.quest`, with optional per-token repo scopes) from telemetry `ingest.json` tokens, filter `GET /ingest/repositories` by caller access, enforce verified `canPush` authorization across every repository-scoped `/ingest/*` write endpoint (`reviews` runs and outcomes, `holds`, `records`, `merges`, `queue`) using HTTP `422` for definitive non-writer refusals per the sender queue contract, and bind `POST /ingest/pr-state` finding text/outcomes (`TOLD`/`SETTLED`) to verified senders — using cached single-flight `canPush` checks so ingest latency and GitHub quota do not regress.

Non-goals: keeping backwards-compatibility shims for legacy shared tokens (pre-production repo; coordinated host rollout is tracked in [kixel-ai/dotfiles#1600](https://github.com/kixel-ai/dotfiles/issues/1600)).

## Plan

Culprit: [#2472](https://github.com/kixel-ai/quest/pull/2472) (shared the telemetry `QUEST_INGEST_TOKEN` with `GET /ingest/github-token` and returned all App-admitted repos on `GET /ingest/repositories`).

Decided 2026-12-25 (maintainer, `/quest-plan`, amended after review): ✅ split broker credentials into separate `~/.config/quest/github-broker.json` + `QUEST_GITHUB_BROKER_TOKENS` (with optional per-token repo allowlists), filter `GET /ingest/repositories` by caller access, enforce `canPush` on every repo-scoped `/ingest/*` write endpoint returning `422` (and partial `{ error, outcomes }` `422` where applicable) for definitive non-writer uploads so `quest records flush` drops them cleanly instead of retrying forever, and bind `pr-state` `TOLD`/`SETTLED` rows to verified senders (rejected: keeping one shared `ingest.json` with server-side scopes; enforcing `canPush` only on `pr-state`-affecting paths; returning `403` on definitive non-writer uploads, which stalls the sender queue per `packages/cli/src/telemetry/send.ts`).

Performance constraint:
- Never issue uncached live GitHub API calls on every ingest upload. Reuse `shared/github.ts`'s TTL-cached + single-flight (`flights`) `canPush(..., fresh: false)` for write endpoints (`reviews`, `holds`, `records`, `merges`, `queue`) and `GET /ingest/repositories` filtering, reserving `fresh: true` for private-repo read-token minting.
- Keep `TOLD`/`SETTLED` verified-sender filtering indexed/pre-filtered in ClickHouse without adding full-table scans.

Implementation:

- **Separate broker credentials (`packages/server/src/auth.ts`, `packages/server/src/ingest.ts`, `packages/server/src/admission.ts`, `packages/cli/src/pr/read-token.ts`, `packages/cli/src/review/claude-sandbox.ts`)**:
  - Parse `QUEST_GITHUB_BROKER_TOKENS` on `kixel.quest` (format `login:githubId@host[;repos=owner/repo,...]=<sha256>`), authorizing `GET /ingest/github-token` exclusively with broker tokens and checking optional per-token `repos` scope before admission/permission checks (returning uniform `403`/`404` without revealing unadmitted private repo existence).
  - Read broker credentials in the CLI from `~/.config/quest/github-broker.json` (mode `0600`, via `readPrivateJson`) instead of `ingest.json`, and ensure reviewer sandboxes deny reading it.
  - Filter `GET /ingest/repositories` to only repositories the caller's token is authorized to access (via cached `canPush` + optional repo scope).
- **Enforce `canPush` on all repo-scoped `/ingest/*` writes (`packages/server/src/ingest.ts`, `packages/server/src/admission.ts`, `packages/server/src/endpoints/{reviews,holds,records,merges,queue}.ts`)**:
  - Check cached `canPush` for the primary repository on `/ingest/reviews`, `/ingest/holds`, `/ingest/records`, `/ingest/merges`, and for every repository referenced in `/ingest/reviews` `upload.outcomes` and non-trusted `/ingest/queue` events (`queueSenders` remain authorized for configured queue daemons).
  - Return HTTP `422` (matching the sender drop/retry contract in `docs/telemetry.md` and `packages/cli/src/telemetry/send.ts`) for definitive non-writer refusals on `/ingest/reviews`, `/ingest/holds`, `/ingest/records`, `/ingest/merges`, and `/ingest/queue`, and reuse the existing `422` `{ error, outcomes }` partial-refusal payload when only specific `outcomes` target a repository the sender cannot push to; reserve `403`/`503` for retryable cases (GitHub API outages or read-endpoint refusals on `/ingest/github-token` and `/ingest/pr-state`).
- **Bind `pr-state` `TOLD`/`SETTLED` to verified senders (`packages/server/src/endpoints/pr-state.ts`, `packages/server/src/endpoints/reviews.ts`)**:
  - Store sender identity (or filter `review_findings` / `finding_outcomes` / `finding_supersessions` against `verified_review_runs` / verified writer uploads) so unverified or historical non-writer rows cannot shadow verified review findings or outcomes returned by `POST /ingest/pr-state`.
- **Docs, rollout & tests (`packages/server/test/`, `packages/cli/test/`, `docs/`)**:
  - Update CLI/server docs for `github-broker.json`, `QUEST_GITHUB_BROKER_TOKENS`, and `422` non-writer refusal behavior.
  - Cross-repo host & server provisioning is tracked in [kixel-ai/dotfiles#1600](https://github.com/kixel-ai/dotfiles/issues/1600).
  - Add server & CLI e2e tests proving: telemetry `ingest.json` tokens are refused on `/ingest/github-token`; broker tokens enforce repo scopes; `/ingest/repositories` omits unreadable private repos; non-writer posts to `/ingest/reviews` (including partial cross-repo `outcomes`), `/ingest/holds`, `/ingest/records`, `/ingest/merges`, and `/ingest/queue` return `422` and are dropped cleanly by `quest records flush`.

## Related

- [Gate webhooks on admitted repositories and add server/cache rate limits](/quest/m0/security/server-webhook-admission-and-limits.md) - adds `rejected` eviction throttling and `pr-state` fan-out bounds on the same server
