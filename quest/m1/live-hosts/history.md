# [M] Persist observed host snapshots and expose gaps in ClickHouse

## Goal

Compare present and past utilization without mistaking missed observations or a counter reset for a performance improvement.

## Plan

- ✅ Give the visibility server an optional read-only subscription to authorized moq.pro host broadcasts. Use the shared decoder, verify the publisher scope matches the configured host, and keep bounded per-host state. Subscription failure degrades that source independently of the HTTP server and ingest routes.
- Batch observed snapshots into ClickHouse. Retain producer, observation and receipt times, source identity, units, coverage and counter epoch. Deduplicate repeated snapshots by host, incarnation and sample identity. Prevent older observations or a retired incarnation from moving latest state backwards.
- Expose current and historical views to the existing restricted reader. Derive rates from counter differences over elapsed observation time within an epoch. Reject negative deltas, resets and nonpositive intervals. Report a long interval as such. Never apportion a recovered total to unseen buckets or interpolate gauge values. Keep legacy rollups and native records from being counted again.
- Test against real ClickHouse with a known trace containing reconnect duplicates, skipped samples, delayed delivery, a source reset, a host reboot and recorder downtime. Compare deltas and gap locations with an independent reduction of the trace.

## Required

- [Publish host snapshots](/quest/m1/live-hosts/publish.md) - shared contract and publisher fixture
