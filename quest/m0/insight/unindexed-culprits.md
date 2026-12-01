# [S] Breakages keep the merge metadata of culprits ClickHouse never saw close

## Goal

A breakage whose culprit merged before ClickHouse ingested its repository (so it has no `pulls` row) still shows the culprit's merge time, tier, and size on `/quality`, `/routing`, and `v_escaped_bugs`, instead of "merge time unknown".

## Plan

Found in review of [kixel-ai/quest#1131](https://github.com/kixel-ai/quest/pull/1131), which stopped the host sender's breakage uploads. Amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): implement this in `packages/server` against ClickHouse rather than the retired Cloudflare Worker (`packages/web`).

- When `POST /webhooks/github` in `packages/server` records a merged fix's `## Caused by` breakages in ClickHouse, check whether each named culprit already has a merged row in `pulls`. For any culprit missing from `pulls`, fetch that single PR's merge metadata once from GitHub (using the server's repo-read token) and insert its `pulls` row (or store its merge metadata on `breakages`).
- A culprit link to no PR is left out, as the host did.

Tests: a fix naming a culprit with no `pulls` row fetches and records that culprit's merge time, tier, and size once; a culprit already in ClickHouse makes zero GitHub API calls.

## Required

- [Push-first ingest server](/quest/m0/visibility/ingest.md) - parses merged PR `## Caused by` breakages into ClickHouse
