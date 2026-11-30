-- What the person's last membership read heard while it lacked an answer from some allowed account, as JSON
-- `{"retry": <the members_retry_at it set>, "accounts": [<GitHub ids that answered>]}`. A `/forge` listing waits only on
-- an installed account outside `accounts` that the person holds no row in, since its repositories may be missing. It
-- counts only while `retry` is `members_retry_at`, so a later read that failed whole, or a Worker from before this,
-- leaves every account in doubt.
ALTER TABLE people ADD COLUMN members_answered TEXT;
