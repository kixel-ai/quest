# [S] Back off failed membership reads per account, not per person

## Goal

When one allowed organization cannot be read, a request that depends on a healthy organization can still get a fresh answer from it, instead of waiting out one backoff for the whole person.

## Plan

`people.members_retry_at` is one timestamp per person, and `Tokens.fresh` skips any read while it is in the future. After a partial failure, a review run posted within the next minute cannot refresh its own organization and answers 503. `people.members_answered` already holds the accounts a partial read answered, tagged with the `members_retry_at` it set, and `GET /forge` waits only on an installed account outside it that the person holds no row in.

- Replace `members_answered` and the person's single `members_retry_at` with a retry time per account, as columns on `account_reads` (keyed by person and account, added with outside collaborators' grants for each account's grant listing stamp), and let `fresh` read just the accounts a caller names (the repositories' owners) when their own backoff has passed.
- With a membership answer per account there too, `doubted()` becomes the same per-account rule as `unsettled()`: an account is settled while the person holds a row in it or it answered recently. Until then a listing still waits (503) while any account's membership read is unanswered and the person holds no row in it.
- Fold the person's `grants_retry_at` (kept apart from `members_retry_at` so a failed grant listing never holds back a membership read) into the same per-account retry.
- Keep one attempt a minute per person and account during an outage; test both paths in `packages/web/test/access.test.ts`.
