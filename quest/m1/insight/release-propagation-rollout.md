# [XS] Verify release webhook subscription and seed pins after deploy

## Goal

Confirm the visibility server is deployed with [release-propagation.md](/quest/m1/insight/release-propagation.md), the GitHub App subscribes to `release` webhooks, and initial `releases` and `repo_pins` rows are populated in ClickHouse for admitted repositories.

## Plan

Split 2026-12-12 from [release-propagation.md](/quest/m1/insight/release-propagation.md) so server implementation is unblocked from host/GitHub App configuration. Once live delivery and `ui_release_propagation` rows are verified, delete this quest.

## Waiting

- Host configuration: deploy `packages/server` containing [release-propagation.md](/quest/m1/insight/release-propagation.md), ensure the GitHub App installation subscribes to `release` webhooks, run the one-time `sync-tree` seed, and verify `quest query "SELECT count() FROM ui_release_propagation"` returns rows for admitted downstreams.

## Required

- [Track release propagation and downstream Nix pins via webhooks and main-push sync](/quest/m1/insight/release-propagation.md) - implements `release` webhook ingest, `flake.lock` parsing, and `ui_release_propagation`
