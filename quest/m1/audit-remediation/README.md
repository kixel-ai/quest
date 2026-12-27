# Fix response-cache concurrency, Dependabot defaults, and ClickHouse session joins

## Goal

Close the remaining P1 runtime, performance, supply-chain, and telemetry-accuracy findings from the December 27 audit after `m0` security and release-gate work clears: restore true SQLite WAL read concurrency, fix `patchBody` and ETag cache collisions, bound `quest-land` blob cache memory, harden `--dependabot` defaults, and fix resumed-session ClickHouse joins and dead-code remnants.

Non-goals: duplicating ClickHouse partitioning/MVs ([`clickhouse-compaction-partitions-ttls-and-mvs.md`](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md)) or `v_sessions` branch attribution ([`server-side-session-pull-attribution.md`](/quest/m1/scaling/server-side-session-pull-attribution.md)).
