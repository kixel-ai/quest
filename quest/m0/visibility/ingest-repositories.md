# [S] Serve repository eligibility on GET /ingest/repositories and enforce at ingest

## Goal

Add `GET /ingest/repositories` to `packages/server` (authenticated by `QUEST_INGEST_TOKEN`, backed by ClickHouse's installed/indexed repositories) so CLI preflight no longer depends on the legacy Cloudflare Worker's `GET /forge`, and enforce the same repository eligibility server-side on `POST /ingest/records` and `POST /ingest/reviews` (including retries, outcome references, and revocation between preflight and upload).

Non-goals: switching CLI callers off `/forge`, deleting `packages/web`, or changing fork and local-only behavior (owned by [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) once this endpoint is deployed).

## Plan

Split 2026-12-10 from [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) so the new server endpoint and ingest enforcement land and deploy on `packages/server` ahead of CLI migration and legacy Worker deletion (expand-before-contract).

Decided 2026-12-02 ([kixel-ai/quest#1258](https://github.com/kixel-ai/quest/pull/1258#issuecomment-7350404232)), 2026-12-03 ([kixel-ai/quest#1308](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)), and 2026-12-06 (maintainer, `/quest-plan`):

- ✅ Add `GET /ingest/repositories` on `packages/server` (authenticated by `QUEST_INGEST_TOKEN`, backed by ClickHouse's `app_repositories` / installed repositories) for CLI preflight so hosts avoid running `token-max` on uncovered repositories, and enforce the same eligibility server-side on `POST /ingest/records` and `POST /ingest/reviews` (rejected: server-side refusal with no preflight endpoint; treating a configured `QUEST_INGEST_TOKEN` as approval for every repository on that host).
- ✅ Enforce repository eligibility on uploads, retries, and outcome references so revocation between preflight and upload refuses the affected repository before insertion. Preserve existing fork and local-only behavior.

Tests: unit and ClickHouse integration tests in `packages/server/test/` covering `GET /ingest/repositories` auth and response, server-side eligibility checks on `POST /ingest/records` and `POST /ingest/reviews`, and refusal before insertion when a repository loses App coverage between preflight and upload (including retries and outcome references).
