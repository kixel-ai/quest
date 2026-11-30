-- The measurements, their completion markers, and the retired detectors' tables, which each repository's object holds
-- now or which nothing uses. The Worker one deploy back reads them from D1 only for an object that never opened since
-- the metrics move, or a repository log begun after it: every indexed repository's object has opened and copied since,
-- and its log was seeded, so in the deploy window only a repository first indexed then fails to open or append, until
-- this Worker serves it. Dropping a table drops its indexes and triggers.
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
