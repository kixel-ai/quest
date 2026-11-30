-- A person's deferral of a waiting prompt, which keeps it out of their inbox and its counts until `until`, epoch ms.
-- An item that changes is a new prompt, so the deferral goes with the old one; the Worker one deploy back reads none.
CREATE TABLE prompt_defers (
	prompt INTEGER NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
	person INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	until INTEGER NOT NULL,
	PRIMARY KEY (prompt, person)
);
