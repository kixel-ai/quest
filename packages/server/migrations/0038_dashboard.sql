-- The dashboard uses the same bounded reader as the CLI.
DROP USER IF EXISTS quest_grafana;
DROP SETTINGS PROFILE IF EXISTS quest_grafana;

-- Expand windows separately from v_shell_cpu's own ARRAY JOIN. Inlining both
-- expansions gives them the same internal column name on deployed ClickHouse.
CREATE OR REPLACE VIEW ui_shell_cpu AS
SELECT days, host, attribution, count() AS groups, sum(copies) AS recorded_copies,
	sum(cpu_ms) / 3600000 AS cpu_hours
FROM v_shell_cpu CROSS JOIN (SELECT arrayJoin([1, 7, 30]) AS days) AS windows
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, attribution;

ALTER TABLE app_repositories ADD COLUMN IF NOT EXISTS archived Bool DEFAULT false;

-- A completed listing, even one with no issues, establishes coverage. A newer
-- webhook wins over a listing still in flight. Renames never change the key.
CREATE TABLE IF NOT EXISTS issue_seeds (
	repository_id UInt64,
	began DateTime64(3, 'UTC'),
	issues Array(Tuple(number UInt32, title String, labels Array(String)))
) ENGINE = ReplacingMergeTree(began)
ORDER BY repository_id;

CREATE TABLE IF NOT EXISTS issue_updates (
	repository_id UInt64,
	number UInt32,
	title String,
	labels Array(String),
	open Bool,
	updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository_id, number);

CREATE OR REPLACE VIEW ui_open_issues AS
WITH changes AS (
	SELECT u.repository_id AS repository_id, u.number AS number, u.title AS title,
		u.labels AS labels, u.open AS open
	FROM issue_updates AS u FINAL INNER JOIN issue_seeds AS s FINAL ON s.repository_id = u.repository_id
	WHERE u.updated_at >= toStartOfSecond(s.began)
)
SELECT repository_id, i.number AS number, i.title AS title, i.labels AS labels
	FROM issue_seeds FINAL ARRAY JOIN issues AS i
	WHERE (repository_id, i.number) NOT IN (SELECT repository_id, number FROM changes)
UNION ALL
SELECT repository_id, number, title, labels FROM changes WHERE open;
