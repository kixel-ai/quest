# [XS] Remove the legacy Worker webhook forwarding from packages/server

## Goal

`packages/server` serves `POST /webhooks/github` with the GitHub App configured and no `GITHUB_WEBHOOK_FORWARD_URL`: it never forwards a delivery to the legacy Worker, so the [webhook rollout](/quest/m0/visibility/webhooks.md) can deploy it without forwarding.

Non-goals: deploying the server, rotating the App's webhook secret, or repointing its URL (the [webhook rollout](/quest/m0/visibility/webhooks.md)'s waits).

## Plan

Split 2026-12-06 from [webhooks.md](/quest/m0/visibility/webhooks.md) ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)) so this code lands with no `## Waiting` item; the rest of the webhook code landed in [kixel-ai/quest#1259](https://github.com/kixel-ai/quest/pull/1259). Decided 2026-12-05 (maintainer, `/quest-import` closing [kixel-ai/quest#1429](https://github.com/kixel-ai/quest/issues/1429)): ✅ direct cutover with no legacy Worker forwarding (rejected: forwarding to `packages/web` with a new `GITHUB_WEBHOOK_SECRET` fallback; a second App).

- Drop `GITHUB_WEBHOOK_FORWARD_URL` from the App env group and the `Webhook` config in `packages/server/src/main.ts` (and its header comment), so the App group is `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, and `QUEST_INTERNAL_OWNERS`.
- Remove the `worker` field and forwarding path from `packages/server/src/shared/webhook.ts`, and the fake Worker from its tests (`test/webhook.test.ts`, `test/identity.test.ts`, `test/ingest.test.ts`).
- Keep `POST /webhooks/github` returning 204 for unknown verified events, and failing a delivery when local processing fails, so GitHub retries it.

Tests: a verified `workflow_run` answers 204 with no outbound request; `installation` and `installation_repositories` still seed repositories, failing the delivery on refresh error; a failed local write answers non-2xx; the server starts with the four App variables and refuses a partial set.
