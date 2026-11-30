# [S] Back off failed membership reads per account, not per person

## Goal

When one allowed organization cannot be read, a request that depends on a healthy organization can still get a fresh answer from it, instead of waiting out one backoff for the whole person.

## Plan

`people.members_retry_at` is one timestamp per person, and `Tokens.fresh` skips any read while it is in the future. After a partial failure, a review run posted within the next minute cannot refresh its own organization and answers 503. `people.members_answered` already holds the accounts a partial read answered, tagged with the `members_retry_at` it set, and `GET /forge` waits only on an installed account outside it that the person holds no row in.

- Replace `members_answered` and the person's single `members_retry_at` with a retry time per account (a column on `org_memberships` cannot hold one for an account the person has no row in, so likely a table keyed by person and account), and let `fresh` read just the accounts a caller names (the repositories' owners) when their own backoff has passed.
- Keep one attempt a minute per person and account during an outage; test both paths in `packages/web/test/access.test.ts`.
