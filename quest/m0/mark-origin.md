# [XS] Send a review post's origin with the pull requests it marks

## Goal

`src/review-posts.ts` in `packages/web` marks a writer's run numbers with `Repository.changed({ pulls, posted: true })`. A 404 on a number only a post marked, such as an issue's number or one that no issue or pull request has, then clears its mark without an issues read. A number a webhook marked still retries a 404 as a replica catching up.

## Plan

- Deploy 1 landed in the PR that claimed this quest: the Repository object takes `posted` and keeps a mark's origin as its `review_post` trigger. Until this quest lands, a post's mark carries no origin. Its 404 then clears only once GitHub's issues endpoint answers with an issue that is no pull request, or 410 for a deleted one. A number that nothing has keeps retrying.
- `web-skew` in `just check` compares against the merge base, so it accepts the field once deploy 1 is on `main`. `scripts/deploy.ts` deploys a compatible intermediate commit first when a commit skews with a live version. This quest still waits for production to run deploy 1, because the public Worker hasn't deployed yet and that ordering hasn't run in production.
- Test that a writer's post naming an issue's number leaves no mark and reads no `/issues/` endpoint.

## Waiting

- Worker rollout: production serves a Worker version tagged with a commit that contains deploy 1. Check the live version's commit tag in Cloudflare.
