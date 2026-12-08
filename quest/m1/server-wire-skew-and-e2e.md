# [M] Add CLI-to-server wire-skew check and end-to-end ClickHouse/cache gate smoke test

## Goal

Add two deterministic gate checks in `quest.toml` (`tier = "gate"`) covering the `packages/cli` ↔ `packages/server` ↔ ClickHouse ↔ `packages/cache` seam so contract breakage fails loud before merge instead of after deployment:

1. **`server-skew` (`cache = false` against merge base):** Verify rolling-deploy expand-before-contract wire compatibility between `HEAD` and `merge-base` across every CLI/CI ingest payload and `packages/server` / `packages/core` parser, catching same-PR or unexpanded-base sender additions that `base`'s strict server parser would reject with HTTP 400 as well as server parser removals that still-emitted `base` CLI payloads violate.
2. **End-to-end pipeline smoke test:** Exercise the real seam in one fast local test reusing `packages/server/test/clickhouse.ts` — CLI ingest post (`records`, `reviews`, `decisions`, `host-metrics`, `queue`, `ci`) → `packages/server` HTTP handler → live throwaway ClickHouse migrations and curated views → `quest query` HTTP read → generated Grafana panel SQL executed against `quest_grafana` (or curated `ui_*`/`v_*` views) → `packages/cache` task-cache event contract — verifying schema, parser, auth, and view alignment end to end.

Non-goals: hitting live production `kixel.quest` or production credentials from `just test` / CI; keeping permanent pre-production wire shims (per `AGENTS.md`, old wire fields are deleted cleanly once hosts roll past, using temporary expand → switch-CLI → contract PR ordering across separately deployed hosts and servers); proving live production deploy state from a git merge-base check alone (rollout verification that production deployed an expanded parser before releasing a new sender stays a separate rollout check); keeping the legacy Cloudflare Worker's `web-skew` script alive past [Worker retirement](/quest/m0/visibility/retire-cf-worker.md).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Wire-skew + e2e canary in gate.** ✅ Add both the deterministic `server-skew` merge-base check and an in-repo ClickHouse/cache e2e smoke test in `quest.toml`, alongside [the server `/healthz` and `/api/health` endpoints](/quest/m1/server-health-freshness.md) (rejected: skipping the wire-skew/e2e gate check; dropping both). Why: stale contract dependents were the #1 mechanical escape class in [mistake-audit.md](/quest/m1/mistake-audit.md) (102/416 escapes), and `packages/server` currently lacks an equivalent to the retiring Worker's `web-skew` check, which already led to mixed-version HTTP 400 regressions and manual sender/server rollout splits.

Implementation notes:

- **Wire-skew script (`server-skew`):** Extract `merge-base(origin/main, HEAD)` via `git archive` into a local `.tmp/` cache keyed by `<merge-base-sha>-<bun.lock-hash>` (self-contained, without depending on `packages/web/scripts/check-skew.ts` surviving [Worker retirement](/quest/m0/visibility/retire-cf-worker.md)). Generate canonical representative payloads (and optional-field variants) from `HEAD`'s CLI/core encoders and verify `base`'s `packages/server` ingest parsers accept them cleanly, and verify `base`'s canonical payloads still parse cleanly under `HEAD`'s `packages/server` parsers. Include `packages/cache` ↔ `packages/server` task-cache event payloads as well.
  - **Rolling-deploy compatibility vs `AGENTS.md` pre-production rule:** Because `packages/cli` (distributed across agent hosts) and `packages/server` (deployed separately) never cut over atomically, wire changes use temporary expand-before-contract ordering (`CONTEXT.md`) rather than same-PR breaks: (1) expand `packages/server` to accept the new field/shape while tolerating the old one, (2) verify the deployed production server accepts the expanded parser before releasing the updated CLI sender that switches to the new shape and stops sending the old field, and (3) contract `packages/server` to remove the old field once `base`'s CLI no longer emits it (so `base` CLI → `HEAD` server passes with zero permanent shims).
- **End-to-end smoke test:** Run against a single throwaway ClickHouse server (`packages/server/test/clickhouse.ts`) with real `routes()` from `packages/server/src/main.ts`, posting through the CLI's real wire builders/client (`packages/cli/src/`), querying back via `quest query`'s client (`packages/cli/src/query.ts`), executing generated Grafana panel SQL (or curated `ui_*`/`v_*` views) against ClickHouse `quest_grafana` / `quest_ro`, and validating the `packages/cache` task-cache event ingestion round-trip. Keep setup and execution fast so it fits comfortably in `tier = "gate"`.
- **Local check wiring:** Register both `server-skew` (`cache = false`) and the e2e smoke test in `quest.toml` (`tier = "gate"`) with accurate `paths`/`inputs`, AND add `server-skew` to `justfile`'s `check` task-name regex selector (and include the e2e smoke test under `test` / `test-packages`) so local `just check` and `just test` run them before the merge queue.
- **Failure-mode verification:** Confirm `server-skew` fails on a simulated breaking sender field addition (strict base parser rejects it) and on a breaking server parser tightening (rejects a still-emitted base CLI payload), passes once a dead field is already absent from `base`'s CLI, and confirm the e2e smoke test fails on a broken view column or auth mismatch.

Tests: unit tests for the skew checker's forward/backward incompatibility detection; `just check` runs `server-skew` and `just test` runs the e2e smoke test whenever `packages/core/`, `packages/cli/`, `packages/server/`, or `packages/cache/` wire surfaces change.

## Related

- [Expose server liveness and pipeline freshness health endpoints](/quest/m1/server-health-freshness.md) - live production freshness monitoring companion to this pre-merge gate check
- [Development as a benchmark](/quest/m1/benchmark/README.md) - one-time manual end-to-end PR parity verification
- [Mistake audit](/quest/m1/mistake-audit.md) - contract-change escape baseline
