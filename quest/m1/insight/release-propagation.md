# [M] Track release propagation and downstream Nix pins via webhooks and main-push sync

## Goal

Ingest published GitHub releases via `release` webhooks and downstream `flake.lock` pin revisions during `packages/server`'s existing `main`-push tree sync into ClickHouse (`releases`, `repo_pins`), and surface a `ui_release_propagation` view and Releases section in `packages/server/dashboards/` showing which admitted downstreams are current or lagging behind each upstream's latest release.

Non-goals: adding periodic GitHub API polling crons (rejected in [visibility/README.md](/quest/m0/visibility/README.md)), automating pin-bump PRs (replaced by scheduled release-tag workflows in [split-and-trim-land.md](/quest/m1/slim-quest/split-and-trim-land.md)), or probing live production deployments.

## Plan

Decided 2026-12-12 (maintainer): ✅ collect release and downstream pin state via GitHub `release` webhooks plus `flake.lock` parsing during the existing `main`-push tree sync (`onRef` / `sync-tree`) with zero periodic polling (rejected: a scheduled GitHub API sweep in `packages/server`).

Implementation notes:

- **ClickHouse schema (`packages/server/migrations/`):**
  - `releases` (`ReplacingMergeTree(ingested_at)` keyed by `(repository_id, tag)`): `repository`, `repository_id`, `tag`, `target_commitish`, `commit_sha`, `prerelease`, `published_at`, `ingested_at`.
  - `repo_pins` (`ReplacingMergeTree(ingested_at)` keyed by `(repository_id, input_name)`): `repository`, `repository_id`, `input_name`, `upstream_repository`, `locked_rev`, `locked_ref`, `commit_sha` (consumer `main` tip), `observed_at`, `ingested_at`.
  - `ui_release_propagation`: joins each admitted repository's latest non-prerelease `releases` row against every consumer's `repo_pins` row whose `upstream_repository` matches, computing whether the pinned `locked_rev` matches the latest release's commit/tag and how long the consumer has lagged since `published_at`.
- **Webhook & sync ingestion (`packages/server/src/shared/`):**
  - Handle `release` (`published`, `edited`, `deleted`) webhooks in `packages/server/src/shared/webhook.ts` (resolving tag commit SHA when the payload carries a branch `target_commitish` via the existing GitHub App client only on release publication).
  - Extend the existing `main`-push tree sync (`onRef` / `sync-tree.ts`) to read root `flake.lock` (when present) alongside `quest/` and upsert each GitHub-backed input (`owner/repo`, `rev`, optional `ref`) into `repo_pins`; seed latest releases and `flake.lock` pins once during `sync-tree` bootstrap so existing repositories populate immediately without a cron.
- **Dashboard (`packages/server/dashboards/`):** add a compact Releases section (or Overview/Releases panel) querying `ui_release_propagation` to show each upstream's latest tag and every lagging consumer with lag age.

Tests: unit and seeded ClickHouse tests in `packages/server/test/` covering `release` webhook verification/ingestion, `flake.lock` parsing (GitHub inputs, `follows` indirections ignored cleanly, missing `flake.lock` handled cleanly), `ui_release_propagation` up-to-date vs. lagging calculation, and dashboard query rendering.

## Related

- [Verify release webhook subscription and seed pins after deploy](/quest/m1/insight/release-propagation-rollout.md) - post-deploy webhook and seed check
- [Split quest land into an internal package and delete land-fix and land-bump](/quest/m1/slim-quest/split-and-trim-land.md) - replaces `land-bump` with scheduled release-tag pin updates
- [Pivot kixel.quest to a ClickHouse visibility and metrics layer](/quest/m0/visibility/README.md) - webhook-driven, zero-cron ingestion architecture
