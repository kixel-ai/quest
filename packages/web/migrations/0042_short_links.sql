-- The previous Worker can still insert a repository without a slug. The next refresh assigns one.
ALTER TABLE repositories ADD COLUMN slug TEXT COLLATE NOCASE CHECK (slug = lower(slug) COLLATE BINARY);
CREATE UNIQUE INDEX repositories_slug ON repositories (slug);

-- An administrator can reserve an alternate slug before the App can index the repository.
CREATE TABLE repository_slug_choices (
	repository_id INTEGER PRIMARY KEY,
	slug TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (slug = lower(slug) COLLATE BINARY),
	assigned INTEGER NOT NULL DEFAULT 0
);

-- An installation can reach a repository before the Worker can assign its short name.
CREATE TABLE repository_slug_blocks (
	repository_id INTEGER PRIMARY KEY,
	installation_id INTEGER NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
	owner TEXT NOT NULL,
	name TEXT NOT NULL
);

-- Existing repositories get their canonical names immediately where those names are unambiguous.
UPDATE repositories AS r SET slug = lower(r.name)
WHERE r.id > 0
	AND r.name <> '' AND r.name NOT GLOB '*[^A-Za-z0-9._-]*'
	AND lower(r.name) NOT IN ('.', '..', 'a', 'accounts', 'alerts', 'api', 'assets', 'decisions', 'factory', 'favicon.svg',
		'forge', 'github', 'heartbeats', 'inbox', 'list', 'live', 'llms.txt', 'llms.txt.json', 'llms.txt.md', 'login', 'mbx', 'ops', 'p',
		'pending', 'people', 'queue', 'quota', 'rebuild', 'records', 'repos', 'reviews', 'setup',
		'sign-in', 'sign-out', 'stats', 'theme', 'tokens', 'transcripts')
	AND NOT EXISTS (SELECT 1 FROM repositories other WHERE other.id > 0 AND other.id <> r.id
		AND other.name = r.name COLLATE NOCASE);

INSERT INTO repository_slug_choices (repository_id, slug, assigned)
SELECT id, slug, 1 FROM repositories WHERE slug IS NOT NULL;
