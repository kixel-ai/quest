-- How each allowed account last answered for a person's membership, so a read that one account cannot answer backs off
-- that account alone. Written only by the person's Tokens object, and by a read failing outside it.
CREATE TABLE membership_reads (
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	account_id INTEGER NOT NULL,
	-- When the account's installation last answered for the person, member or not, epoch ms; null until it has.
	read_at INTEGER,
	-- Set while the last attempt failed: no attempt before it, and the account stays in doubt until one answers.
	retry_at INTEGER,
	PRIMARY KEY (github_id, account_id)
);

-- Carried over from the person-wide `members_at`, `members_retry_at`, and `members_answered`, which a Worker one deploy
-- back still reads and this one still writes for it.
INSERT INTO membership_reads (github_id, account_id, read_at, retry_at)
SELECT p.github_id, a.github_id, p.members_at,
	CASE WHEN p.members_retry_at IS NOT NULL
		AND NOT (json_extract(p.members_answered, '$.retry') IS p.members_retry_at
			AND a.github_id IN (SELECT value FROM json_each(p.members_answered, '$.accounts')))
	THEN p.members_retry_at END
FROM people p JOIN accounts a
WHERE EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id)
	AND (p.members_at IS NOT NULL OR p.members_retry_at IS NOT NULL);

-- An account's cached answers go with its last installation, so a reinstall asks again. A trigger, so an Installation
-- object one deploy back that removes the installation clears them too, in both copies.
CREATE TRIGGER membership_reads_uninstall AFTER DELETE ON installations
WHEN OLD.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM installations WHERE account_id = OLD.account_id)
BEGIN
	DELETE FROM membership_reads WHERE account_id = OLD.account_id;
	UPDATE people SET members_answered = json_set(members_answered, '$.accounts',
		json((SELECT json_group_array(value) FROM json_each(members_answered, '$.accounts') WHERE value IS NOT OLD.account_id)))
	WHERE OLD.account_id IN (SELECT value FROM json_each(members_answered, '$.accounts'));
END;
