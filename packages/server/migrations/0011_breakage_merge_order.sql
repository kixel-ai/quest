-- Which fix's merge each incident field came from, so a named incident's severity and finder follow merge order however
-- its fixes are delivered: a fix's value replaces a stored one only when it merged no earlier than the stored one's.
ALTER TABLE breakages
	ADD COLUMN IF NOT EXISTS found_merged Nullable(DateTime64(3, 'UTC')) COMMENT 'When the fix naming found and reviewer merged; null when unknown or neither is named.' AFTER reviewer,
	ADD COLUMN IF NOT EXISTS severity_merged Nullable(DateTime64(3, 'UTC')) COMMENT 'When the fix naming severity merged; null when unknown or none is named.' AFTER severity;
