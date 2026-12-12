# [L] Publish opt-in host snapshots with gauges and reset-aware counters

## Goal

Run an explicitly started Quest metrics daemon on a consenting host. Any authorized consumer can join its moq.pro broadcast mid-run and get the current sample without reading a log or connecting to the host.

## Plan

- ✅ Use the local exporter and existing service and mount checks where present, with native collection where needed (rejected replacing all exporters, browser SSH fan-out and mandatory background services). Select sources at setup. Preserve the existing checks' per-mount thresholds, missing mounts, unchecked scopes and failed services. Preserve the difference between unavailable and zero.
- Cover CPU time and core count, pressure, memory capacity and availability, disk capacity and free space by mount, I/O and network counters, and local exporter cache statistics where supported. Distinguish system activity from measured CI workloads. Expose units, capture time and source availability. Keep host policy, installation and inventory in the private deployment repository.
- ✅ Publish exporter hit and miss counters for shared cache lookups. A local hit need never reach the server. Keep server lookup rates separate from build reuse, show unknown for empty denominators, and leave per-repository regressions to measured task savings and CI resource trends. Do not scan mbx logs or assign a host counter delta to a build.
- Use the shared protocol package for a bounded, versioned host snapshot and a fixture both ends decode. Use a per-host publication scope, producer incarnation, increasing sample identity and source timestamps. A restarted source or replaced disk can reset a counter independently of the publisher. Treat gauges as point samples and counters as cumulative within that source's lifetime.
- Use the `@moq/json` Snapshot producer on a timed track. Send complete state on join and reconnect with the original observation times. Only a successful new observation advances its timestamp, even if the value is unchanged. Bound memory to current state under backpressure. Use the supported Bun transport in `@moq/net` and document a standalone read-only consumer. Accept only a grant for the configured host. Keep secrets, command lines, usernames and arbitrary exporter labels out of the broadcast.
- Exercise the packaged CLI and a local relay with two independent consumers, late join, restart, a slow reader, source failure and a host with no exporter. Verify opt-out leaves CLI startup and builds untouched.

## Related

- [Vango cache accounting](https://github.com/kixel-ai/rust2/issues/1692) - future build outcomes and cheap host counters, independent of this publisher
- [Host wire cleanup](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - preserve individual gate and cache facts while retiring unused status fields
