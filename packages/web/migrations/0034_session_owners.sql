-- Whose each session is: its sender, and the repository its record names. A transcript's URL names neither, and the
-- records are in each repository's object, so this map finds them in one query. The posts log derives it.
CREATE TABLE session_owners (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	sender INTEGER NOT NULL,
	repository_id INTEGER NOT NULL,
	PRIMARY KEY (harness, session)
);
CREATE INDEX session_owners_sender ON session_owners (sender);

INSERT INTO session_owners (harness, session, sender, repository_id)
SELECT harness, session, sender, repository_id FROM session_records;

-- The Worker one deploy back still writes the records here until this one replaces it, so what it writes keeps the map.
CREATE TRIGGER session_owners_insert AFTER INSERT ON session_records BEGIN
	INSERT INTO session_owners (harness, session, sender, repository_id)
	VALUES (NEW.harness, NEW.session, NEW.sender, NEW.repository_id)
	ON CONFLICT (harness, session) DO UPDATE SET repository_id = excluded.repository_id
	WHERE session_owners.sender = excluded.sender;
END;
CREATE TRIGGER session_owners_update AFTER UPDATE OF repository_id ON session_records BEGIN
	UPDATE session_owners SET repository_id = NEW.repository_id
	WHERE harness = NEW.harness AND session = NEW.session AND sender = NEW.sender;
END;
CREATE TRIGGER session_owners_delete AFTER DELETE ON session_records BEGIN
	DELETE FROM session_owners WHERE harness = OLD.harness AND session = OLD.session AND sender = OLD.sender;
END;
