# [XS] Require the review membership RPC after the Worker handoff

## Goal

The deploy check blocks any Worker version that needs `Tokens.reviewMembership` while live Tokens objects lack it.

## Plan

The serving implementation already refreshes `org_memberships` through `Tokens.fresh`. The first public deploy adds `reviewMembership` while keeping the existing membership gate and an optional RPC call for review uploads. Once the previous objects have drained, call `reviewMembership` through the inferred binding type so `packages/web/scripts/skew.ts` checks it. Verify that the check rejects a Tokens class without the RPC and passes against the serving class.

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this follow-up (rejected: dropping it).

## Waiting

- kixel.quest: Wait for a Worker with `Tokens.reviewMembership` to serve production and for earlier versions without it to leave the live set. Verify the deployed commit and the Durable Object version data used by `packages/web/scripts/deploy.ts`.
