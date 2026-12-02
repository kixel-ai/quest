-- Append-only agent telemetry. Each table is a ReplacingMergeTree on its natural key, versioned by `ingested_at`, so a
-- retried or resent post replaces its earlier copy; read through the `v_*` views, which hide the deduplication.
-- Tables keyed by an entity carry no partition, so `FINAL` deduplicates across all of it; time series partition by
-- the month of the instant their key holds.
-- One agent session's record (packages/core/src/core/record.ts), replaced by a resend under its harness and session.
CREATE TABLE IF NOT EXISTS sessions (
	harness LowCardinality(String),
	session String,
	parent Nullable(String),
	repository LowCardinality(String) COMMENT 'The base repository as lowercase `owner/repo`.',
	branch Nullable(String),
	quest Nullable(String),
	pulls Array(UInt32) COMMENT 'Its PRs in `repository`; its cost counts equally toward each.',
	role LowCardinality(String),
	size LowCardinality(Nullable(String)) COMMENT 'The routing''s quest size or review level, the entry it ran, and its writer A/B arm and cohort; null when unrouted.',
	model LowCardinality(Nullable(String)),
	effort LowCardinality(Nullable(String)),
	arm LowCardinality(Nullable(String)),
	cohort LowCardinality(Nullable(String)),
	models Array(Tuple(model Nullable(String), effort Nullable(String), input UInt64, cache_write UInt64, cache_read UInt64, output UInt64, cost Float64, complete Bool)) COMMENT 'Tokens and API list-price cost by model, and their totals.',
	input_tokens UInt64,
	cache_write_tokens UInt64,
	cache_read_tokens UInt64,
	output_tokens UInt64,
	cost Float64,
	complete Bool COMMENT 'False when `cost` is a lower bound.',
	start DateTime64(3, 'UTC'),
	end DateTime64(3, 'UTC'),
	duration_ms UInt64 MATERIALIZED toUInt64(greatest(0, dateDiff('millisecond', start, end))),
	waits Array(Tuple(kind LowCardinality(String), start DateTime64(3, 'UTC'), end DateTime64(3, 'UTC'), until Nullable(String))) COMMENT 'Its timed waits; empty when unread, as for a session on another host.',
	host LowCardinality(String) COMMENT 'The host that uploaded it, as its ingest token names it.',
	raw String COMMENT 'The record as sent, for fields without a column (gated runs, shell groups, the time split, passed-over entries).' CODEC(ZSTD(3)),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (harness, session)
COMMENT 'One agent session per (harness, session); read v_sessions';

-- Per-tool-call, shell-command, and future OpenTelemetry spans, linked to their session.
CREATE TABLE IF NOT EXISTS otel_spans (
	trace_id String,
	span_id String,
	parent_span_id String DEFAULT '',
	harness LowCardinality(String),
	session String,
	repository LowCardinality(String),
	name LowCardinality(String) COMMENT 'The tool or span name, such as `Bash` or `quest gate`.',
	kind LowCardinality(String) DEFAULT '',
	start DateTime64(6, 'UTC'),
	end DateTime64(6, 'UTC'),
	duration_us UInt64 MATERIALIZED toUInt64(greatest(0, dateDiff('microsecond', start, end))),
	status LowCardinality(String) DEFAULT '',
	attributes Map(LowCardinality(String), String),
	host LowCardinality(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(start)
ORDER BY (trace_id, span_id)
COMMENT 'Agent trace spans (tool calls, shell commands); join sessions on (harness, session)';

-- A host's heartbeat: the sessions it saw end since its last one, so a record never received shows as lost.
CREATE TABLE IF NOT EXISTS heartbeats (
	host LowCardinality(String),
	at DateTime64(3, 'UTC'),
	ended Array(Tuple(repository String, harness String, session String)),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (host, at)
COMMENT 'Host liveness and the sessions each host saw end';
