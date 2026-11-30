// What each repository's object records in D1 once it derives its views of the posts log under a derivation (see
// src/rederive/), so the deploy's check sees, without asking every object, any that still serves runs in part.

/** The statement recording that repository `?1`'s object derived the posts log under `?2`, holding `?3` runs in part, at `?4`. */
export const RECORD = `INSERT INTO posts_derived (repository_id, derivation, unkept, at)
	SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM repositories WHERE id = ?1)
	ON CONFLICT (repository_id) DO UPDATE SET derivation = excluded.derivation, unkept = excluded.unkept, at = excluded.at`;

/** The indexed repositories whose objects, once they derived the posts log, still held review runs in part. */
export const UNKEPT = `SELECT d.repository_id, d.derivation, d.unkept FROM posts_derived d
	JOIN repositories r ON r.id = d.repository_id WHERE d.unkept > 0 ORDER BY d.repository_id`;
