# [XS] Drop the person-wide membership backoff columns

## Goal

`people.members_retry_at` and `people.members_answered` are gone, and `reread` passes the accounts it names to `Tokens.fresh` through the inferred binding type, so nothing keeps the person-wide backoff that `membership_reads` replaced.

## Plan

`membership_reads` (migration 0046) keeps each account's last answer and backoff; the Worker still writes the two old columns from it (`members.legacy`) for a Worker one deploy back, and `auth.refresh` types the Tokens stub as one that may ignore `accounts`, so an older object reads every account under the person's one backoff.

Start only after a successful `deploy` run on `main` shipped the Worker with `membership_reads` and earlier Tokens objects left the live set (`packages/web/migrations/AGENTS.md`, `packages/web/scripts/skew.ts`). Link that run in the PR's Validation.

- Add a D1 migration that first drops trigger `membership_reads_uninstall` (0046) and recreates it clearing only `membership_reads`, since SQLite refuses to drop a column a trigger references. It then drops both columns. Delete `members.legacy` and its callers, and `disallow`'s `members_answered` update.
- Call `fresh` on the stub `tokens()` returns, untyped, so the skew check covers the `accounts` argument.
- Update `packages/web/test/nix.test.ts`, which inserts `members_retry_at`, and the legacy assertions in `packages/web/test/access.test.ts`.
