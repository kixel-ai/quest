-- The record views, which each repository's object derives from the raw store's logs now. Each table's indexes and
-- triggers go with it; `workflow_drop` on `queue_drops` wrote `workflow_marks`. `session_owners` stays, which the
-- posts log derives in D1.
DROP TRIGGER IF EXISTS workflow_drop;
DROP TABLE closed_pulls;
DROP TABLE runs;
DROP TABLE run_pulls;
DROP TABLE review_runs;
DROP TABLE review_findings;
DROP TABLE review_rounds;
DROP TABLE quest_days;
DROP TABLE session_pulls;
DROP TABLE session_models;
DROP TABLE session_times;
DROP TABLE session_records;
DROP TABLE breakages;
DROP TABLE review_records;
DROP TABLE workflow_points;
DROP TABLE workflow_series;
DROP TABLE workflow_versions;
DROP TABLE workflow_marks;
