-- The version of the `quest` whose rules each session ran under, as decisions and review runs already carry it, so
-- cost and routing can be compared across releases. A row stored before senders sent it reads `unknown`, as a
-- session whose stop recorded none does.
ALTER TABLE sessions
	ADD COLUMN IF NOT EXISTS rules_version LowCardinality(String) DEFAULT 'unknown' COMMENT 'The `quest` version whose rules it ran under, as its stop hook queued it; `unknown` when none did.' AFTER cohort;

-- 0017's v_sessions with rules_version.
CREATE OR REPLACE VIEW v_sessions AS
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost, complete,
	start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits) AS person_wait_ms,
	models, waits, host
FROM sessions FINAL
COMMENT 'One row per agent session, with wait totals by kind (ms)';

-- A view's `SELECT *` fixes its columns when it is created, so recreate 0017's v_priced_sessions to pick up
-- rules_version.
CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';
