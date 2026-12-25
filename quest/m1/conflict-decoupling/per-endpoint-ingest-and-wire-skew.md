# [M] Split ingest endpoints, wire payloads, and e2e ingest tests into per-endpoint modules with skew auto-discovery

## Goal

Eliminate the highest-rate wire-contract conflict hotspot (`packages/server/test/wire.ts`, 58% 24 h overlap rate across 155 overlapping pairs, plus central `packages/server/src/{wire,ingest,rows}.ts` and `tests/e2e/ingest.test.ts`) by splitting every `/ingest/*` endpoint into a vertical slice — one server endpoint module, one wire-payload module, and one e2e ingest test file per kind — with directory auto-discovery in `packages/server/scripts/skew.ts` that preserves compile-time `Complete<T>` / enum-variant exhaustiveness and rolling-deploy compatibility across pre-split merge bases.

Non-goals: changing any wire schema, HTTP route path, or rolling-deploy expand-before-contract rules, or modifying ClickHouse table schemas.

## Plan

Decided 2026-12-25 (maintainer authorization, conflict-magnet audit): ✅ split server ingest wiring, row mappers, canonical wire payloads, and e2e ingest tests into one module per endpoint kind with directory auto-discovery in `skew.ts`, preserving full TypeScript exhaustiveness checks and backward-compatible extraction of pre-split merge bases (rejected: keeping central `src/wire.ts` / `test/wire.ts` switchboards; weakening `Complete<T>` or `Unemitted` compile-time checks).

Implementation:

- **Per-endpoint server modules (`packages/server/src/endpoints/<kind>.ts`)**:
  - Give each endpoint (`merges`, `records`, `reviews`, `decisions`, `quota`, `heartbeats`, `holds`, `ci`, `queue`, `host-metrics`, `subscription-quota`, `alerts`, `task-cache`, `pr-state`) its own module under `packages/server/src/endpoints/<kind>.ts` exporting its `path`, `parse(body, now)`, row mapping (moved from `packages/server/src/rows.ts`), and ingest handler/table target (moved from `packages/server/src/ingest.ts`).
  - Keep a thin, generated-or-checked registry in `packages/server/src/wire.ts` (or auto-discovered index + a type-level exhaustiveness check `satisfies Record<IngestKind | "task-cache" | "pr-state", EndpointSpec>`) so adding or editing one endpoint touches only its own file and, for brand-new kinds only, a single sorted registration line.
  - Keep `packages/protocol/src/ingest.ts` split into per-endpoint protocol modules (`packages/protocol/src/ingest/<kind>.ts`) where endpoints currently share one large file, re-exporting only the minimal shared primitives (`INGEST` route map / common validators) so two PRs evolving different endpoint schemas never collide.
- **Per-endpoint wire payloads with preserved type exhaustiveness (`packages/server/test/wire/<kind>.ts`)**:
  - Move the shared type utilities (`Complete<T>`, `Variants<T>`, `NOW`, `Unsent`/`Unemitted` helpers) into `packages/server/test/wire/shared.ts`.
  - Split the 14 endpoints out of monolithic `packages/server/test/wire.ts` into `packages/server/test/wire/<kind>.ts`, each declaring its own local `Unsent` / `Unemitted` / `Unposted` constraints and exporting typed `payloads` verified at compile time against that endpoint's parser return type (`Complete<Body<K>, Unsent>` and exhaustive enum variants).
  - Add a unit test ensuring every endpoint in `packages/server/src/endpoints/` has a matching `packages/server/test/wire/<kind>.ts` (and vice versa) so no endpoint can silently drop out of `server-skew`.
- **Directory auto-discovery + pre-split transition fallback in `packages/server/scripts/skew.ts`**:
  - Update `extract()` and `load()` in `packages/server/scripts/skew.ts` to extract and load `packages/server/src/endpoints/*.ts` and `packages/server/test/wire/*.ts` when present, while seamlessly falling back to loading legacy single-file `packages/server/src/wire.ts` + `packages/server/test/wire.ts` when checking against a pre-split merge base commit!
  - Update `[tests.server-skew]` paths in `quest.toml` to watch `packages/server/src/endpoints/` and `packages/server/test/wire/`.
  - Keep `MissingWireError` fail-closed when a tree has neither the directory layout nor the legacy single-file layout.
- **Split `tests/e2e/ingest.test.ts` by endpoint (`tests/e2e/ingest/<kind>.test.ts`)**:
  - Break `tests/e2e/ingest.test.ts` into focused per-endpoint test files under `tests/e2e/ingest/` sharing a tiny helper, both eliminating merge conflicts and improving parallel `bun test` distribution across ClickHouse slots.
- **Verification**:
  - Extend `packages/server/test/skew.test.ts` explicitly across all 4 matrix combinations: legacy-vs-legacy, legacy-vs-split, split-vs-legacy, and split-vs-split (including refusal checks for removed fields, new unaccepted enum values, and missing wire modules).
  - Run `just check` (including live `server-skew` against pre-split `origin/main`) and `just test`.

## Related

- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - touches the `host-metrics` endpoint and wire payloads
- [Split packages/manifest from core and decouple packages/land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - further narrows `[tests.server-skew]` input fan-out
