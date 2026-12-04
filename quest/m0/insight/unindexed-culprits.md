# [S] Breakages keep the merge metadata of culprits ClickHouse never saw close

## Goal

A breakage whose culprit merged before ClickHouse ingested its repository (so it has no `pulls` row) still shows the culprit's merge time, tier, and size on `/quality`, `/routing`, and `v_escaped_bugs`, instead of "merge time unknown". For historical incidents, `v_model_cells` and `v_escaped_bugs` recover a known merge time for the same culprit repository and PR.

## Plan

Found in review of [kixel-ai/quest#1131](https://github.com/kixel-ai/quest/pull/1131), which stopped the host sender's breakage uploads. Amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): implement this in `packages/server` against ClickHouse rather than the retired Cloudflare Worker (`packages/web`).

- When a merged fix’s attribution is admitted, check whether the named culprit already has a merged row in `pulls`. Schedule the same check when repository evidence admits a deferred reference. Outside PR delivery, fetch each missing culprit’s merge metadata once from GitHub with the server’s repo-read token and record it in ClickHouse.
- A culprit link to no PR is left out, as the host did.

Tests: a fix naming a culprit with no `pulls` row fetches and records that culprit's merge time, tier, and size once; a culprit already in ClickHouse makes zero GitHub API calls. Repeat with a reference admitted after seeding and verify that redelivery schedules no duplicate lookup.

Historical rows can lack `culprit_merged` even when a qualified culprit has a local merged PR. Resolve that merge time once for `v_model_cells` and `v_escaped_bugs`. Match by the culprit’s proven repository identity at the time and PR number. If a former repository name was reused and the old identity cannot be established, leave the time unknown. Exercise the rename and name-reuse case. Verify the discovery delay and the seven-day escape count, including a same-numbered PR in another repository and an observation before merge. The local case makes zero forge calls.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Fold historical merge-time recovery into the unindexed-culprit quest. Both escape views can use the qualified local PR to count older escapes without another forge request. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Required

- [GitHub webhooks](/quest/m0/visibility/webhooks.md) - parses merged PR `## Caused by` breakages into ClickHouse
- [Cross-repository culprits](/quest/m0/insight/cross-repo-culprits.md) - supplies rename-safe attribution for historical merge-time lookups.

## Closes

- [#1233](https://github.com/kixel-ai/quest/issues/1233)
