-- How many read-only installation tokens each of a person's tokens had minted in each hour, so a person's hourly cap is
-- one atomic statement and the Tokens page shows which host is minting. Only the current hour is read, and a person's
-- older rows go on their next mint. A revoked token's rows stay, since its mints still count against its person.
CREATE TABLE installation_mints (
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	token_id INTEGER NOT NULL,
	-- Whole hours since the epoch.
	hour INTEGER NOT NULL,
	count INTEGER NOT NULL,
	PRIMARY KEY (github_id, token_id, hour)
);
