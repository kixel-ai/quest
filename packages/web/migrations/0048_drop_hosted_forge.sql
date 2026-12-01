-- Drops what the retired hosted forge stored, which no Worker since its retirement reads: its repositories' index rows
-- (negative ids, whose rows in tables with a foreign key to `repositories` cascade), the placeholder installation they
-- named, and its tables. Rows other tables keep under a negative `repository_id` without such a key are left in place.
-- The raw store's historical logs keep its streams, which a rebuild skips.
DELETE FROM repositories WHERE id < 0;
DELETE FROM installations WHERE id = 0;
DROP INDEX repositories_hosted;
ALTER TABLE repositories DROP COLUMN hosted_id;
ALTER TABLE repositories DROP COLUMN web;
DROP TABLE hosted_leases;
DROP TABLE hosted_events;
DROP TABLE hosted_thread_comments;
DROP TABLE hosted_threads;
DROP TABLE hosted_reviews;
DROP TABLE hosted_comments;
DROP TABLE hosted_holds;
DROP TABLE hosted_pulls;
DROP TABLE hosted_diffs;
DROP TABLE hosted_checks;
DROP TABLE hosted_refs;
DROP TABLE hosted_access;
DROP TABLE hosted_repositories;
