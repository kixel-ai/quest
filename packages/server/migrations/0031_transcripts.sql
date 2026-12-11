-- Session transcripts an opted-in host uploads (packages/core/src/core/transcript.ts), one row per line. The key names
-- the line by its file and byte offset, so a retried or overlapping chunk replaces its own rows. It holds no time, so
-- the table takes no partition, as 0001 sets out, and a retry never lands in another partition than what it replaces.
-- The key's order is the read path: a session's files, each line in file order, so `/api/query` pages one session
-- within quest_reader's limits, and a search names its repository and sessions to read only their granules.
CREATE TABLE IF NOT EXISTS transcripts (
	repository_id UInt64 COMMENT 'The repository''s GitHub ID, as the sender resolved its name.',
	harness LowCardinality(String) COMMENT 'The CLI that ran the session; join sessions on (harness, session), a Claude sub-agent''s record on (harness, parent), since its file sits under its parent''s session.',
	session String COMMENT 'The harness''s session ID.',
	file String COMMENT 'The transcript file''s name, never its local path: the session''s own file and each sub-agent''s.',
	byte_offset UInt64 COMMENT 'Where the line starts in its file, in bytes; reading a file''s lines in this order reproduces it.',
	line String COMMENT 'The line as the harness wrote it, without its newline.' CODEC(ZSTD(3)),
	repository LowCardinality(String) COMMENT 'The repository as lowercase owner/repo when the chunk was sent.',
	host LowCardinality(String) COMMENT 'The host that uploaded it, as its ingest token names it.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, harness, session, file, byte_offset)
COMMENT 'One uploaded session transcript line per row. Every quest_ro token (and Grafana) reads it, and rows never expire. A whole session can exceed a query''s limits: page it by (file, byte_offset), such as WHERE repository_id = ? AND harness = ? AND session = ? AND (file, byte_offset) > (?, ?) ORDER BY file, byte_offset LIMIT 500 (fewer where lines run large), and bound a search by repository_id and session';
