# [M] Check membership and review push access on the person's own token

## Goal

Kixel Quest reads a person's membership in each allowed account, and a review uploader's push access, on that person's own GitHub user access token, so no installation's hourly limit can refuse a sign-in, a `quest login` bearer's check, or a `POST /reviews`. A person whose user token is gone (expired refresh token, revoked App) is refused with a message to sign in at kixel.quest again, in a status `quest` keeps the upload queued for.

Non-goals: `/forge` reads ([sibling quest](/quest/m0/github-spend/forge-user-token.md)).

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`): ✅ a person without a usable user token is refused and told to sign in again, never read on an installation's token (rejected: falling back to the installation token, which keeps the budget dependency and a second path).

Agent: every membership read moves, web sessions' included, not only the review path, so one reader remains.

- `members.lookup` (`packages/web/src/members.ts`) reads `GET /user/memberships/orgs/{org}` for each allowed account with an installation, on the token `Tokens` holds (`auth.userToken` already refreshes it; `repository.ts` builds a plain `Api` on it). GitHub documents the endpoint for GitHub App user access tokens under the App's `Members: read` organization permission; confirm against GitHub before building on it. A 404 is no membership, `state` must be `active`, and the person's own account stays theirs without asking. The `/user/:id` login lookup goes, since the endpoint names the token's holder.
- `pushAccess` in `packages/web/src/review-posts.ts` reads the uploader's push access on the same token (for example `permissions.push` from `GET /repos/{owner}/{repo}`).
- No usable token (`SignedOut`) refuses the request with the sign-in message. `quest` drops the sessions of a 401 or 403, so pick another status and check that `quest`'s sender keeps the upload queued and prints the message. GitHub failing on a valid token stays a 503 with `Retry-After`.
- Delete what only served installation-token checks: `MEMBERS_RESERVE`, the gate's `members` ask, `REVIEW_RESERVE`, `REVIEW_SENDER_SHARE`, the per-sender review budget and `Refused`'s `budget` reason, `ReviewCheck`, `Tokens.reviewMembership` and its optional-binding shim, step 5 of the handoff in `packages/web/README.md`, and [members-rollout-skew](/quest/m0/members-rollout-skew.md) if still open. Requests on a user token are not installation spend, so they stay out of `spend.ts`.
- [#1104](https://github.com/kixel-ai/quest/pull/1104) adds per-account membership backoff because one installation can fail while others answer; on one user token most of that goes away. Whichever lands second reconciles them.

Tests: against the fake GitHub, with every installation's limit reported spent, a sign-in, a bearer check, and a review upload with push access all succeed on the user token; a person without a token, or whose token GitHub rejects, is refused with the sign-in message in a non-dropping status; a 5xx from GitHub is a 503 with `Retry-After`; a person who left an organization loses it on the next read.

Verify in production: a day after deploy, installations show no `members` spend and no `forge` spend from review checks in `github_spend`.
