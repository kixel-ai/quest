# [XS] Require the review membership RPC after the Worker handoff

## Goal

The deploy check blocks any Worker version that needs `Tokens.reviewMembership` while live Tokens objects lack it.

## Plan

The serving implementation already refreshes `org_memberships` through `Tokens.fresh`. The first public deploy adds `reviewMembership` while keeping the existing membership gate and an optional RPC call for review uploads. Once the previous objects have drained, call `reviewMembership` through the inferred binding type so `packages/web/scripts/skew.ts` checks it. Verify that the check rejects a Tokens class without the RPC and passes against the serving class.

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this follow-up (rejected: dropping it).

## Waiting

- kixel.quest: Wait for Worker versions without `Tokens.reviewMembership` to leave the live set. A Worker with it serves production: the [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) made version `beb49741-6525-47f4-8643-bd97586daa62` serve at 2026-12-01 00:07:47Z from public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has [#1097](https://github.com/kixel-ai/quest/pull/1097)'s merge commit `b116b054` as an ancestor. It replaced `2400f60c-71c4-4507-a438-906d24a3bfd4`. Check the Durable Object version data `packages/web/scripts/deploy.ts` reads, with the Cloudflare API token, for any live version older than `beb49741`.
