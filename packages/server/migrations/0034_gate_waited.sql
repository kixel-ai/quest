-- A gate run's admission wait split by reason, as the sender's `waited` object gives it (packages/core/src/core/
-- host-metrics.ts). A row from a sender that predates it reads null.
ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS waited_load_ms Nullable(UInt64) COMMENT 'Milliseconds it waited for admission on CPU load; null where the sender sent no split.' AFTER wait_reason;
ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS waited_memory_ms Nullable(UInt64) COMMENT 'Milliseconds it waited for admission on memory; null where the sender sent no split.' AFTER waited_load_ms;
ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS waited_queue_ms Nullable(UInt64) COMMENT 'Milliseconds it waited for admission behind other callers, finish-first and priority yields included; null where the sender sent no split.' AFTER waited_memory_ms;

-- A view's `SELECT *` fixes its columns when it is created, so recreate 0015's v_host_gate_runs to pick up the split.
CREATE OR REPLACE VIEW v_host_gate_runs AS
SELECT g.* EXCEPT (repository), ifNull(g.repository, nullIf(s.repository, '')) AS repository,
	if(g.repository IS NULL OR g.repository = s.repository, s.pulls, []) AS pulls
FROM host_gate_runs AS g FINAL
LEFT JOIN sessions AS s FINAL ON g.harness = s.harness AND g.session = s.session;

-- 0015's v_host_waits with a gate queue wait's split; an agent admission's reads null.
CREATE OR REPLACE VIEW v_host_waits AS
SELECT host, person, start, context, repository, harness, session, pulls, command, recipe, task, crate,
	'gate-queue' AS kind, wait_reason, dateDiff('millisecond', start, ifNull(admitted, end)) AS wait_ms,
	waited_load_ms, waited_memory_ms, waited_queue_ms
FROM v_host_gate_runs WHERE wait_reason IS NOT NULL OR ifNull(admitted, end) > start
UNION ALL
SELECT w.host, w.person, w.start, 'agent', nullIf(s.repository, ''), w.harness, w.session, s.pulls,
	NULL, NULL, NULL, NULL, 'agent-admit', w.wait_reason, dateDiff('millisecond', w.start, w.end), NULL, NULL, NULL
FROM host_admit_waits AS w FINAL
LEFT JOIN sessions AS s FINAL ON w.harness = s.harness AND w.session = s.session;
