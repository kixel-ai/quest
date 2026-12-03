# [S] Breakages keep the merge metadata of culprits ClickHouse never saw close

## Goal

A breakage whose culprit merged before ClickHouse ingested its repository (so it has no `pulls` row) still shows the culprit's merge time, tier, and size on `/quality`, `/routing`, and `v_escaped_bugs`, instead of "merge time unknown".

## Plan

Found in review of [kixel-ai/quest#1131](https://github.com/kixel-ai/quest/pull/1131), which stopped the host sender's breakage uploads. Amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): implement this in `packages/server` against ClickHouse rather than the retired Cloudflare Worker (`packages/web`).

- When a merged fix’s attribution is admitted, check whether the named culprit already has a merged row in `pulls`. Schedule the same check when repository evidence admits a deferred reference. Outside PR delivery, fetch each missing culprit’s merge metadata once from GitHub with the server’s repo-read token and record it in ClickHouse.
- A culprit link to no PR is left out, as the host did.

Tests: a fix naming a culprit with no `pulls` row fetches and records that culprit's merge time, tier, and size once; a culprit already in ClickHouse makes zero GitHub API calls. Repeat with a reference admitted after seeding and verify that redelivery schedules no duplicate lookup.

Include a previously ingested breakage with a null `culprit_merged` whose qualified culprit now has a local merged PR. Use its local merge time when the stored value is absent, consistently for `v_model_cells` and `v_escaped_bugs`. Check discovery delay and the inclusive seven-day window, including exclusion of pre-merge observations. Keep an unknown merge time when neither source has one. Two repositories with the same PR number must resolve independently.

## Waiting

- Maintainer: Should the missing-culprit-metadata quest also handle older breakages whose culprit is already in the local PR index? ([issue 1233](https://github.com/kixel-ai/quest/issues/1233))
  - Extend the existing quest (Recommended) - both escape views can recover the qualified culprit’s merge time locally while preserving the no-fetch path.
  - Create a separate view-only fix - can ship earlier but splits responsibility for the same metadata.
  - Drop the import - leaves older rows understating escapes even after the PR is indexed.

## Closes

- [#1233](https://github.com/kixel-ai/quest/issues/1233)

## Required

- [GitHub webhooks](/quest/m0/visibility/webhooks.md) - parses merged PR `## Caused by` breakages into ClickHouse
