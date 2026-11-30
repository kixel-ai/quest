// What each repository's object records in D1 once it derives its views of the posts log under a derivation (see
// src/rederive/), so the deploy's check sees, without asking every object, any that serves runs in part or failed.

/**
 * The statement recording that repository `?1`'s object derived the posts log under `?2`, holding `?3` runs in part,
 * failing with `?4` if it did, at `?5`. A report older than the one D1 holds changes nothing, so a retried report
 * landing after a newer one (a read's owed publish racing `just rebuild`) can't replace it.
 */
export const RECORD = `INSERT INTO posts_derived (repository_id, derivation, unkept, error, at)
	SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM repositories WHERE id = ?1)
	ON CONFLICT (repository_id) DO UPDATE SET derivation = excluded.derivation, unkept = excluded.unkept,
		error = excluded.error, at = excluded.at WHERE excluded.at >= posts_derived.at`;

/**
 * The indexed repositories whose objects, the last time they derived the posts log, failed or still held review runs
 * in part.
 */
export const UNKEPT = `SELECT d.repository_id, d.derivation, d.unkept, d.error FROM posts_derived d
	JOIN repositories r ON r.id = d.repository_id WHERE d.unkept > 0 OR d.error IS NOT NULL ORDER BY d.repository_id`;

/** How long a failed rebuild of a repository's views of the posts log waits before a read tries it again: one sweep. */
export const RETRY = 15 * 60 * 1000;
