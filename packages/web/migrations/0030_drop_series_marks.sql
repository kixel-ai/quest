-- Judging keeps its marks in `metric_marks` (0029_raw_metrics.sql), and no Worker since writes them to `metric_series`,
-- so the trigger that copied the previous Worker's writes goes, then the columns: the table holds only what a run's
-- artifacts say. A raw store seed written before this keeps them, which a rebuild leaves out (`rows` in src/raw.ts).
DROP TRIGGER metric_marks_copied;
ALTER TABLE metric_series DROP COLUMN noisy_at;
ALTER TABLE metric_series DROP COLUMN level_at;
ALTER TABLE metric_series DROP COLUMN level_sha;
ALTER TABLE metric_series DROP COLUMN prior_at;
ALTER TABLE metric_series DROP COLUMN prior_sha;
