# [XS] Verify release webhook subscription and seed pins after deploy

## Goal

Confirm the visibility server is deployed with release propagation tracking, the GitHub App subscribes to `release` webhooks, and initial `releases` and `repo_pins` rows are populated in ClickHouse for admitted repositories.

## Plan

Split 2026-12-12 from release propagation tracking so server implementation is unblocked from host/GitHub App configuration. Once live delivery and `ui_release_propagation` rows are verified, delete this quest.

## Waiting

- Host configuration: deploy `packages/server` containing release propagation tracking, ensure the GitHub App installation subscribes to `release` webhooks, run the one-time `sync-tree` seed, and verify `quest query "SELECT count() FROM ui_release_propagation"` returns rows for admitted downstreams.
