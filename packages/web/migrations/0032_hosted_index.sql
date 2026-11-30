-- Hosted repositories in the index every page reads: each one's Refs Durable Object writes a `repositories` row, and
-- the `quests`, `pulls`, `prompts`, and `readers` rows under it, as a GitHub repository's object does for its own.
-- The Worker one deploy back reads none of the new columns, but does see the new installation row: its sweep drops it
-- as no account's, with the hosted rows naming it, and its GitHub access read drops hosted readers. After a rollback,
-- each index pass of the Worker that writes them restores the installation and its repository's rows.

-- The installation every hosted repository's row names, since `repositories.installation_id` must name one. No
-- installation of the App has id 0, so nothing asks GitHub about it, and every sweep of installations skips it.
INSERT INTO installations (id, account, updated_at) VALUES (0, '', 0);

-- The hosted repository a row indexes, null for a GitHub one, whose deletion takes its index rows with it. A hosted
-- row's own id is the negated hosted id, so it never meets a GitHub repository's.
ALTER TABLE repositories ADD COLUMN hosted_id INTEGER REFERENCES hosted_repositories (id) ON DELETE CASCADE;
CREATE UNIQUE INDEX repositories_hosted ON repositories (hosted_id) WHERE hosted_id IS NOT NULL;

-- Where a hosted repository's pages are, as the origin its last index pass was asked from; null for GitHub's.
ALTER TABLE repositories ADD COLUMN web TEXT;
