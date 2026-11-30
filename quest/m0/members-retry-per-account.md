# [S] Back off failed membership reads per account, not per person

## Goal

When one allowed organization cannot be read, a request that depends on a healthy organization can still get a fresh answer from it, instead of waiting out one backoff for the whole person.

## Plan

`people.members_retry_at` is one timestamp per person, and `Tokens.fresh` skips any read while it is in the future. After a partial failure, a review run posted within the next minute cannot refresh its own organization and answers 503, and `GET /forge` answers 503 for everyone while any account stays unreadable (such as a suspended installation).

- Record the failed account ids and each account's retry time, and let `fresh` read just the accounts a caller names (the repositories' owners) when their own backoff has passed.
- Let `reads.info` answer 503 only when the unreadable account is one the person holds no confirmed row for.
- Keep one attempt a minute per person and account during an outage; test both paths in `test/access.test.ts`.
