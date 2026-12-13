# [M] Track release propagation and downstream Nix pins via webhooks and main-push sync

## Goal

Ingest published GitHub releases via `release` webhooks and downstream `flake.lock` pin revisions during `packages/server`'s existing `main`-push tree sync into ClickHouse (`releases`, `repo_pins`), and surface a `ui_release_propagation` view and Releases section in `packages/server/dashboards/` showing which admitted downstreams are current or lagging behind each upstream's latest release.

Non-goals: adding periodic GitHub API polling crons (rejected in [visibility/README.md](/quest/m0/visibility/README.md)), automating pin-bump PRs (replaced by scheduled release-tag workflows in [split-and-trim-land.md](/quest/m1/slim-quest/split-and-trim-land.md)), or probing live production deployments.

## Plan

Decided 2026-12-12 (maintainer): ✅ collect release and downstream pin state via GitHub `release` webhooks plus `flake.lock` parsing during the existing `main`-push tree sync (`onRef` / `sync-tree`) with zero periodic polling (rejected: a scheduled GitHub API sweep in `packages/server`).

Implementation notes:

- **ClickHouse schema (`packages/server/migrations/`):**
  - `releases` (`ReplacingMergeTree(ingested_at)` keyed by `(repository_id, tag)`): `repository`, `repository_id`, `tag`, `target_commitish`, `commit_sha`, `prerelease`, `published_at`, `ingested_at`.
  - Complete versioned pin snapshots mirroring `quest_trees` + `quest_snapshots` (`packages/server/src/shared/tree.ts:68-69`):
    - `repo_pin_snapshots` (`ReplacingMergeTree(ingested_at)` keyed by `(repository_id, commit_sha)`): `repository`, `repository_id`, `commit_sha`, `pushed_at`, `pins UInt32` (recording `0` when `flake.lock` is absent or removed so deleted lockfiles clear prior pins), `ingested_at`.
    - `repo_pins` (`ReplacingMergeTree(ingested_at)` keyed by `(repository_id, commit_sha, input_name)`): `repository`, `repository_id`, `commit_sha`, `pushed_at`, `input_name`, `upstream_repository`, `locked_rev`, `locked_ref`, `ingested_at`.
  - `ui_release_propagation`: selects each admitted consumer's latest snapshot by `argMax(commit_sha, pushed_at)` from `repo_pin_snapshots FINAL` (so removed/renamed inputs and deleted lockfiles disappear immediately and delayed webhooks cannot overwrite newer pushes), then joins its `repo_pins` rows against each upstream repository's latest non-prerelease `releases` row to compute whether `locked_rev` matches and how long the consumer has lagged since `published_at`.
- **Webhook & sync ingestion (`packages/server/src/shared/`):**
  - Handle `release` (`published`, `edited`, `deleted`) webhooks in `packages/server/src/shared/webhook.ts` (resolving tag commit SHA when the payload carries a branch `target_commitish` via the existing GitHub App client only on release publication).
  - Extend the existing `main`-push tree sync (`onRef` / `sync-tree.ts`) to read root `flake.lock` alongside `quest/` and write the complete snapshot (`repo_pins` rows if any, followed by the `repo_pin_snapshots` row with `pins = rows.length`, including `0` when `flake.lock` is absent); seed latest releases and `flake.lock` snapshots once during `sync-tree` bootstrap so existing repositories populate immediately without a cron.
- **Dashboard (`packages/server/dashboards/`):** add a compact Releases section (or Overview/Releases panel) querying `ui_release_propagation` to show each upstream's latest tag and every lagging consumer with lag age.

Tests: unit and seeded ClickHouse tests in `packages/server/test/` covering `release` webhook verification/ingestion, `flake.lock` snapshot parsing (GitHub inputs, `follows` indirections ignored cleanly, renamed/removed inputs and removed `flake.lock` writing an empty snapshot that clears prior pins, out-of-order delayed pushes not overwriting a newer `pushed_at`), `ui_release_propagation` up-to-date vs. lagging calculation, and dashboard query rendering.

## Related

- [Verify release webhook subscription and seed pins after deploy](/quest/m1/insight/release-propagation-rollout.md) - post-deploy webhook and seed check
- [Split quest land into an internal package and delete land-fix and land-bump](/quest/m1/slim-quest/split-and-trim-land.md) - replaces `land-bump` with scheduled release-tag pin updates
- [Pivot kixel.quest to a ClickHouse visibility and metrics layer](/quest/m0/visibility/README.md) - webhook-driven, zero-cron ingestion architecture
