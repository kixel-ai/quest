ALTER TABLE sessions ADD COLUMN IF NOT EXISTS idle_ms Nullable(UInt64)
	COMMENT 'Time between turns that no wait covers. NULL without turns, or from before it was split from timing.unknown_ms.';
ALTER TABLE sessions COMMENT COLUMN IF EXISTS empty_poll_turns 'Responses that only polled a background command and saw nothing new, Codex and Claude. NULL when unmeasured.';
