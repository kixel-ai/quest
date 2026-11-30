-- The App's slug is read from GitHub when needed, so a rename on GitHub needs no migration.
ALTER TABLE app DROP COLUMN slug;
