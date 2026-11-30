-- The host each session ran on: the label of the token that sent it, as `quest login` names it for the machine, kept as
-- it was when the upload was accepted. Null for one sent before uploads kept it.
ALTER TABLE session_records ADD COLUMN host TEXT;
-- So the factory finds whether a host ever sent here without reading every session.
CREATE INDEX session_records_host ON session_records (sender, host, repository_id);

-- Each host's heartbeats, as the `posts` stream holds them: the first and the latest a person's token of that label
-- sent, epoch ms, so a host that stopped sending shows however long ago it did, and the table holds a row a host.
CREATE TABLE heartbeats (
	sender INTEGER NOT NULL,
	host TEXT NOT NULL,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	PRIMARY KEY (sender, host)
);

-- Each session a heartbeat said its host saw end, keyed by its repository and sender as well, so one person's heartbeat
-- never hides another's; one with no record from its sender in its repository is a record the store never received.
CREATE TABLE heartbeat_sessions (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	sender INTEGER NOT NULL,
	host TEXT NOT NULL,
	-- When the heartbeat that first named it was accepted, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, sender, harness, session)
);
CREATE INDEX heartbeat_sessions_at ON heartbeat_sessions (repository_id, at);
