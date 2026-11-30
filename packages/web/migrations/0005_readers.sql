-- Who can read each repository on GitHub, so a page shows a person only what GitHub would.

-- Anyone can read a public repository. Until its installation is next refreshed, a repository counts as private.
ALTER TABLE repositories ADD COLUMN private INTEGER NOT NULL DEFAULT 1;

-- The repositories each person's token lists as theirs to read in each installation, replaced whole on each read.
CREATE TABLE readers (
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	PRIMARY KEY (github_id, repository_id)
);
CREATE INDEX readers_repository ON readers (repository_id);
