-- An acceptance reuses the reviewed turns. Keep the pre-acceptance lock and the
-- interim status together so recovery can verify the subsequent GitHub success.
ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS checkpoint Nullable(String) COMMENT 'PR checkpoint before any acceptance, as JSON.';
ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS review_status Nullable(String) COMMENT 'GitHub node ID of the interim review status.';
CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';
