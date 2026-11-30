-- How far the views hold a stream of the raw store: every entry through `key`, an R2 object's, from its seeding on.
-- It moves past each entry in the batch that writes the entry's rows, and nothing else writes them.
CREATE TABLE raw_cursors (
	stream TEXT NOT NULL PRIMARY KEY,
	key TEXT NOT NULL
);

-- Each entry a replay skipped because its statements could not be derived from it, and why. A rebuild tries each again.
CREATE TABLE raw_skipped (
	stream TEXT NOT NULL,
	key TEXT NOT NULL,
	error TEXT NOT NULL,
	PRIMARY KEY (stream, key)
);

-- Each finished run attempt whose metrics are stored and that is queued for flakes and regressions to judge, noted in
-- the batch that does so. `runs` is a view of the raw store and says only that an attempt finished; this says what the Worker
-- did about it, once, and no rebuild touches it.
CREATE TABLE judged_runs (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	PRIMARY KEY (repository_id, id, attempt)
) WITHOUT ROWID;
-- Until now a finished attempt's row was written in that batch. One the Worker a deploy back finishes after this
-- would be noted nowhere, so the daily pass would take it up once more: merge its samples into the history that holds
-- them already, and queue it to be judged again. That Worker's batch stores a `metric_runs` row for an attempt with
-- metrics and a `metric_judging` row for one it queues, though, so noting either here too, as the new Worker's own
-- batch does, leaves each attempt taken up once. One with neither row stored nothing and was queued nowhere, so
-- reading it again repeats nothing.
INSERT INTO judged_runs (repository_id, id, attempt)
SELECT repository_id, id, attempt FROM runs WHERE conclusion IS NOT NULL;

CREATE TRIGGER judged_by_metrics AFTER INSERT ON metric_runs
BEGIN
	INSERT OR IGNORE INTO judged_runs (repository_id, id, attempt) VALUES (NEW.repository_id, NEW.run_id, NEW.attempt);
END;

CREATE TRIGGER judged_by_queue AFTER INSERT ON metric_judging
BEGIN
	INSERT OR IGNORE INTO judged_runs (repository_id, id, attempt) VALUES (NEW.repository_id, NEW.run_id, NEW.attempt);
END;
