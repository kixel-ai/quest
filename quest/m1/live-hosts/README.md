# [M] Live host metrics over MoQ

## Goal

A consumer can open a private host broadcast and immediately see the latest measurements. The dashboard and CLI can also read historical changes from ClickHouse. Hosts without the optional publisher keep working normally.

## Plan

Decided with the maintainer on 2026-12-12.

- ✅ Publish a timestamped snapshot with cumulative counters and gauges per opted-in host via a dedicated private moq.pro project. Give the browser, history subscriber and other tools independent, scoped reads (rejected periodic status POSTs, a server-only live proxy and a second ordered copy of every metric).
- ✅ The daemon owns host metrics only. It must never own gate admission, task deduplication, builds, cancellation, session execution, session status or provider quotas. Only the explicit service command starts it. Other CLI commands never discover or wait for it. This supersedes the earlier suggestion to combine gate coordination with publishing. The independent [gate overhead measurement](https://github.com/kixel-ai/quest/pull/1882) found a gate daemon would save only about 50 ms of startup; the rest of the overhead was in-process and fixed directly.
- ✅ Preserve durable uploads for individual session, review, CI, gate and cache records. Use snapshots only for replaceable state. The server samples them into ClickHouse. A disconnected reader can recover a cumulative change over an interval within one counter epoch. Show missing intermediate gauges as gaps (rejected a durable spool and application acknowledgements for samples).
- Verify a publisher, an independent tool and the dashboard against the same changing measurements. Disconnect the recorder while live readers continue, then restart the publisher. Compare the resulting history with the original observations. Run a normal build on a host without the service.

## Related

- [Host rollout](https://github.com/kixel-ai/dotfiles/issues/1010) - private deployment and service configuration stay downstream
- [Fleet checks](https://github.com/kixel-ai/dotfiles/issues/998) - host inventory, mount policy and service expectations
