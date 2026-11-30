-- The measurements, their completion markers, and the retired detectors' tables, which each repository's object holds
-- now or which nothing uses. The Worker one deploy back reads them from D1 only to open an object that never opened
-- since the metrics move, to seed a repository log begun since, and in an admin's rebuild: every indexed repository's
-- object has opened since, so until this Worker serves, only a log's first append, a newly indexed repository's
-- object, and a rebuild fail. Dropping a table drops its indexes and triggers.
DROP TABLE metric_points;
DROP TABLE metric_series;
DROP TABLE metric_runs;
DROP TABLE test_results;
DROP TABLE test_passes;
DROP TABLE judged_runs;
DROP TABLE metric_judging;
DROP TABLE metric_verdicts;
DROP TABLE metric_marks;
DROP TABLE test_unfiled;
DROP TABLE test_flakes;
DROP TABLE filings;
DROP TABLE bisects;
DROP TABLE bottleneck_targets;
DROP TABLE bottleneck_reports;
