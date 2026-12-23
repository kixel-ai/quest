ALTER TABLE queue_events ADD COLUMN IF NOT EXISTS failures Array(Tuple(workflow String, job String, step Nullable(String), units Array(String)))
	COMMENT 'The jobs that failed a dropped candidate''s build, each with its first failed step and the units its `quest: <unit> failed` lines name; empty when not recorded.' AFTER reason;
