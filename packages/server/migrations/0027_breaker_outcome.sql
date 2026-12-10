-- A `quest break` session's outcome, so the adversarial breaker pilot's readout counts reproduced defects per PR. A row
-- stored before senders sent them, and any session but a `breaking` one, reads null.
ALTER TABLE sessions
	ADD COLUMN IF NOT EXISTS breaker_verdict LowCardinality(Nullable(String)) COMMENT 'A `breaking` session''s outcome: `reproduced`, `clean`, or `outage`; null for any other role or one that ended without one.' AFTER rules_version,
	ADD COLUMN IF NOT EXISTS breaker_summary Nullable(String) COMMENT 'What a `reproduced` verdict''s reproducer showed; null for any other verdict.' AFTER breaker_verdict;

-- 0019's v_sessions with the breaker outcome.
CREATE OR REPLACE VIEW v_sessions AS
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, breaker_verdict, breaker_summary, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens,
	cost, complete, start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits) AS person_wait_ms,
	models, waits, host
FROM sessions FINAL
COMMENT 'One row per agent session, with wait totals by kind (ms)';

-- A view's `SELECT *` fixes its columns when it is created, so recreate 0019's v_priced_sessions to pick up the
-- breaker outcome.
CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';
