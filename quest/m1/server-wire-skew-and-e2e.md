# [M] Add CLI-to-server wire-skew check and end-to-end ClickHouse/cache gate smoke test

## Goal

Add two deterministic gate checks in `quest.toml` (`tier = "gate"`) covering the `packages/cli` ↔ `packages/server` ↔ ClickHouse ↔ `packages/cache` seam so contract breakage fails loud before merge instead of after deployment:

1. **`server-skew` (`cache = false` against merge base):** Verify expand-before-contract wire compatibility between `HEAD` and `merge-base` across every CLI/CI ingest payload and `packages/server` / `packages/core` parser, catching unrolled new sender fields that the deployed base server would reject with HTTP 400 and removed fields that older deployed CLIs still emit.
2. **End-to-end pipeline smoke test:** Exercise the real seam in one fast local test reusing `packages/server/test/clickhouse.ts` — CLI ingest post (`records`, `reviews`, `decisions`, `host-metrics`, `queue`, `ci`) → `packages/server` HTTP handler → live throwaway ClickHouse migrations and curated views → `quest query` HTTP read → dashboard panel read (`/api/ui/:panel`) → `packages/cache` task-cache event contract — verifying schema, parser, auth, and view alignment end to end.

Non-goals: hitting live production `kixel.quest` or production credentials from `just test` / CI; keeping the legacy Cloudflare Worker's `web-skew` script alive past [Worker retirement](/quest/m0/visibility/retire-cf-worker.md).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Wire-skew + e2e canary in gate.** ✅ Add both the deterministic `server-skew` merge-base check and an in-repo ClickHouse/cache e2e smoke test in `quest.toml`, alongside [the server `/health` freshness endpoint](/quest/m1/server-health-freshness.md) (rejected: skipping the wire-skew/e2e gate check; dropping both). Why: stale contract dependents were the #1 mechanical escape class in [mistake-audit.md](/quest/m1/mistake-audit.md) (102/416 escapes), and `packages/server` currently lacks an equivalent to the retiring Worker's `web-skew` check, which already led to mixed-version HTTP 400 regressions and manual sender/server rollout splits.

Implementation notes:

- **Wire-skew script (`server-skew`):** Model merge-base extraction and caching on `packages/web/scripts/check-skew.ts` (so it survives `packages/web` deletion). Generate canonical representative payloads (and optional-field variants) from `HEAD`'s CLI/core encoders and verify `base`'s `packages/server` ingest parsers accept them cleanly (or require an explicit server-first rollout before a sender emits a new field that `base`'s strict parser rejects), and verify `base`'s canonical payloads still parse cleanly under `HEAD`'s `packages/server` parsers. Include `packages/cache` ↔ `packages/server` task-cache event payloads as well.
- **End-to-end smoke test:** Run against a single throwaway ClickHouse server (`packages/server/test/clickhouse.ts`) with real `routes()` from `packages/server/src/main.ts`, posting through the CLI's real wire builders/client (`packages/cli/src/`), querying back via `quest query`'s client (`packages/cli/src/query.ts`), reading key dashboard panels (`/api/ui/...`), and validating the `packages/cache` task-cache event ingestion round-trip. Keep setup and execution fast so it fits comfortably in `tier = "gate"`.
- **Failure-mode verification:** Confirm `server-skew` fails on a simulated breaking sender field addition (strict base parser rejects it) and on a breaking server parser tightening (rejects a base CLI payload), and confirm the e2e smoke test fails on a broken view column or auth mismatch.

Tests: unit tests for the skew checker's forward/backward incompatibility detection; `quest.toml` registers both `server-skew` (`cache = false`) and the e2e smoke test with accurate `paths`/`inputs` so `just check` and `just test` run them whenever `packages/core/`, `packages/cli/`, `packages/server/`, or `packages/cache/` wire surfaces change.

## Related

- [Expose server liveness and pipeline freshness health endpoints](/quest/m1/server-health-freshness.md) - live production freshness monitoring companion to this pre-merge gate check
- [Development as a benchmark](/quest/m1/benchmark/README.md) - one-time manual end-to-end PR parity verification
- [Mistake audit](/quest/m1/mistake-audit.md) - contract-change escape baseline
