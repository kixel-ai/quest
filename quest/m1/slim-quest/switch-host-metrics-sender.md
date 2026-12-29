# [S] Switch CLI host-logs to slim host-metrics uploads and mark retired fields Unsent

## Goal

Stop sending `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` from `packages/cli/src/telemetry/host-logs.ts`, and mark those fields `Unsent` (with their nested enums `Unemitted`) in `packages/server/test/wire/host-metrics.ts` so the next release clears `server-skew` for contracting the server parser.

Non-goals: deleting the optional server-side parsers, `WORKLOAD_GROUPS`, `HostSpec`, `CacheSavingsSummary`, or `cache_savings` view references (owned by [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) once a release includes this change).

## Plan

Split out from [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) on 2026-12-28 (maintainer, `/quest-plan` parallelism audit) to satisfy `server-skew`'s `server-deployed` floor before dropping legacy fields on the CLI sender.

Implementation details:

- **`packages/cli/src/telemetry/host-logs.ts` and `docs/telemetry/flush.md`:**
  - Omit `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` when constructing queued and posted `HostMetricsUpload` bodies (sending only `host`, `at`, `gateRuns`, and `admitWaits`), and confirm `drainQueue`'s `freshHostMetrics` + `parseHostMetrics` round-trip preserves absent fields without re-adding empty legacy arrays.
  - Delete `hostSpec()` and remove the `cacheSavings` branch from `Lists`, `take()`, and `coveredOnly()`.
  - Ensure `drainLog` cleanly skips any historical `kind: "run"` (`cacheSavings`) log line if encountered in `host-runs/` without failing the drain.
  - Update `docs/telemetry/flush.md` to remove the `spec` fields note so it describes only `gateRuns` and `admitWaits`.
  - Add a `host-logs` unit test asserting that the actual JSON body passed to `fetch` in `drainQueue` contains **only** the keys `host`, `at`, `gateRuns`, and `admitWaits` (no `spec`, `rollups`, `cacheSavings`, or `cacheScrapes`), so Step 3's strict parser cannot drop uploads.
- **`packages/server/test/wire/host-metrics.ts`:**
  - Declare `type Unsent = "spec" | "rollups" | "cacheScrapes" | "cacheSavings";` and `type Unemitted` covering their retired nested enum paths (`cacheSavings.kind`, `cacheSavings.tier`, `cacheSavings.units.baselineProvenance`, `cacheSavings.units.outcome`, `cacheScrapes.kind`, `cacheScrapes.source`).
  - Update `canonical` to `satisfies Canonical<Body, Unsent>` and `payloads` to `bodies<Body, Unsent, Unemitted>(...)`, dropping `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` from `canonical` and their entries from the variants map (keeping `gateRuns` and `admitWaits` payloads and variants intact).
  - Update any test importing `canonical` from `wire/host-metrics.ts` that expects legacy fields (`tests/e2e/e2e.test.ts`, `packages/server/test/ui-operations.test.ts`), while keeping explicit server-side unit tests for optional legacy payloads until Step 3 deletes the parsers.
- **Verification**: run `server-skew` (confirming `newSender` passes against `server-deployed` and `main`, and `newServer` passes against the latest release tag), `just check`, and `just test`.

## Required

- [Expand POST /ingest/host-metrics for slim uploads and drop dead views](/quest/m1/slim-quest/expand-host-metrics-and-drop-dead-views.md) - server must accept slim uploads before the CLI drops legacy fields

## Waiting

- kixel-ai/quest: `server-deployed` tag includes the host-metrics server expansion from `expand-host-metrics-and-drop-dead-views.md` (verify `git show server-deployed:packages/core/src/host-metrics.ts` marks `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` optional)

## Related

- [Contract the host-metrics wire to gate runs and admission waits](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - deletes server parsers once a release includes this change
