-- A private GitHub repository moved onto Kixel Quest under its own name: once the hosted repository mirrors to it, its
-- GitHub row is mirror-only, so the index stops reading it and its name resolves to the hosted row. Kept on the hosted
-- row, since the index drops and recreates a GitHub row whenever the App loses and regains it. The Worker one deploy
-- back reads none of these columns, so after a rollback it indexes a mirror-only row again and refuses reads of the
-- name as both hosted and indexed.

-- The GitHub repository id whose row the move cut over to mirror-only, or null for none.
ALTER TABLE hosted_repositories ADD COLUMN cutover_from INTEGER;
-- When the move cut over, epoch ms: the history cutoff, past which the GitHub row's log holds nothing the hosted row's
-- pages show. Null while it has not.
ALTER TABLE hosted_repositories ADD COLUMN cutover_at INTEGER;
CREATE UNIQUE INDEX hosted_repositories_cutover ON hosted_repositories (cutover_from) WHERE cutover_from IS NOT NULL;

-- Whether a hosted repository is a throwaway copy, such as a move's pre-cutover smoke test, which /repos may delete.
-- Only one created so can be; it never mirrors.
ALTER TABLE hosted_repositories ADD COLUMN scratch INTEGER NOT NULL DEFAULT 0;
