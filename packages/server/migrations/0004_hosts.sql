-- Host resources, cache savings, and GitHub quota, as hosts push them.
-- One host's hourly resource rollup, with its gate runs and agent admission waits.
CREATE TABLE IF NOT EXISTS host_metrics (
	host LowCardinality(String),
	hour DateTime('UTC'),
	cores UInt16,
	memory_bytes UInt64,
	cpu_ms UInt64,
	memory_avg_bytes UInt64,
	memory_peak_bytes UInt64,
	psi_cpu_ms UInt64 COMMENT 'Pressure stall time (PSI `some`) in the hour.',
	psi_memory_ms UInt64,
	psi_io_ms UInt64,
	disk_read_bytes UInt64,
	disk_write_bytes UInt64,
	net_rx_bytes UInt64,
	net_tx_bytes UInt64,
	gate_runs UInt32,
	gate_queue_ms UInt64,
	gate_run_ms UInt64,
	admit_waits UInt32,
	admit_wait_ms UInt64,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(hour)
ORDER BY (host, hour)
COMMENT 'Hourly host utilization, pressure, gate and admission waits; read v_host_health';

-- One host's hourly cache use and what it saved, by cache (such as `tasks`, `nix`, or `mbx`).
CREATE TABLE IF NOT EXISTS cache_savings (
	host LowCardinality(String),
	hour DateTime('UTC'),
	cache LowCardinality(String),
	hits UInt32,
	misses UInt32,
	saved_ms UInt64,
	bytes UInt64,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(hour)
ORDER BY (host, hour, cache)
COMMENT 'Hourly cache hits and estimated savings per host';

-- One GitHub rate-limit sample (packages/core/src/core/quota.ts), for the person whose token the host used.
CREATE TABLE IF NOT EXISTS quota_samples (
	person LowCardinality(String),
	host LowCardinality(String),
	resource LowCardinality(String) COMMENT 'core or graphql.',
	at DateTime('UTC'),
	limit UInt32,
	used UInt32,
	reset DateTime('UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (person, host, resource, at)
COMMENT 'GitHub rate-limit samples by person, host, and resource';

-- The direct GitHub API attempts a host's quest made in one UTC clock hour.
CREATE TABLE IF NOT EXISTS quota_requests (
	person LowCardinality(String),
	host LowCardinality(String),
	hour DateTime('UTC'),
	requests UInt32,
	partial Bool COMMENT 'Whether the host started counting partway through the hour.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(hour)
ORDER BY (person, host, hour)
COMMENT 'Hourly GitHub request counts per host';
