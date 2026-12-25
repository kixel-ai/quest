# [M] Split dashboards, hooks, pr/next phases, GitHub test fakes, and Nix checks into per-domain modules

## Goal

Eliminate the remaining mid-frequency structural merge-conflict hotspots across dashboards (`packages/server/dashboards/{queries,pages}.ts`, `dashboards/ui/dashboard.js` — 31 commits in 14 days), agent hooks (`packages/cli/src/quest/hooks.ts`), PR next-action evaluation (`packages/cli/src/pr/next.ts`), shared GitHub test fakes (`packages/test-support/src/github.ts`, 60 commits in 90 days), and inline checks in `flake.nix` so concurrent feature PRs land cleanly in separate domain files.

Non-goals: changing dashboard UX, query SQL outputs, hook enforcement semantics, `quest next` decision policies (tracked in [cli-redesign](/quest/m1/cli-redesign/README.md)), or adding a frontend bundler.

## Plan

Decided 2026-12-25 (maintainer authorization, conflict-magnet audit): ✅ split these five multi-domain monoliths along their natural vertical seams (dashboard tab, agent harness, PR evaluation phase, GitHub REST route group, and Nix check derivation) while keeping runtime behavior and zero-build dashboard serving identical (rejected: keeping monolithic files and relying on frequent rebases; introducing a frontend JS build step for `dashboards/ui/`).

Implementation:

- **Dashboards by tab (`packages/server/dashboards/`)**:
  - Split `packages/server/dashboards/queries.ts` and `packages/server/dashboards/pages.ts` into per-tab/per-report modules under `packages/server/dashboards/queries/<tab>.ts` and `packages/server/dashboards/pages/<tab>.ts` with thin typed barrel indexes aggregating `queries` and `pages` for `server.ts`, `pages.test.ts`, and `ui.test.ts`.
  - Split `packages/server/dashboards/ui/dashboard.js` (55 KB) into native ES modules under `packages/server/dashboards/ui/` (shared state/fetch/formatting helpers + one module per dashboard tab, served directly by `packages/server/dashboards/server.ts` with `type="module"` in `index.html` and included in `nix/server.nix` — zero bundler needed).
- **Agent hooks by harness (`packages/cli/src/quest/hooks/`)**:
  - Split `packages/cli/src/quest/hooks.ts` into shared hook primitives (`types.ts`, `dispatch.ts`) plus one module per harness (`claude.ts`, `codex.ts`, `agy.ts`) so edits to one harness's payload format or guard never collide with another harness.
- **PR next-action evaluator by phase (`packages/cli/src/pr/next/`)**:
  - Split `packages/cli/src/pr/next.ts` into cohesive phase modules (e.g., candidate/state collection, gate/review/decision classification, host routing, and rendering/JSON output), staying orthogonal to any policy changes in [pr-policy-evaluator.md](/quest/m1/cli-redesign/pr-policy-evaluator.md) and [next-single-pr-json-and-exit-codes.md](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md).
- **Fake GitHub server by route domain (`packages/test-support/src/github/`)**:
  - Split `packages/test-support/src/github.ts` into `world.ts` (shared state types/store) plus per-domain route handler modules (`pulls.ts`, `checks.ts`, `reviews.ts`, `issues.ts`, `contents.ts`, `merges.ts`, `app.ts`) composed by `packages/test-support/src/github.ts` so its public `@kixel-ai/quest-test-support/github` export remains identical while PRs adding endpoints for different GitHub APIs never collide.
- **Extract inline Nix checks from `flake.nix` (`nix/checks/`)**:
  - Move the inline `mk-flake`, `bun-version`, and `package` check expressions out of `flake.nix` into dedicated `nix/checks/{mk-flake,bun-version,package}.nix` files imported by `flake.nix`, updating `[tests.package-mk-flake]` and `[tests.package-cli]` paths in `quest.toml` accordingly.
- **Verification**:
  - Confirm dashboard asset serving and UI tests (`packages/server/test/{dashboard,pages,ui}.test.ts`), CLI hook/next tests, `nix flake check --no-build`, `nix build .#checks.<system>.mk-flake .#checks.<system>.bun-version`, and `just check && just test` all pass with zero behavioral change.

## Related

- [Extract pure PR policy evaluator](/quest/m1/cli-redesign/pr-policy-evaluator.md) - touches PR next-action evaluation logic
- [Consolidate next onto single-PR JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - touches `quest next` output and exit codes
- [Fix pages.test.ts EXPLAIN timeout, parallelize ClickHouse views, and split server and e2e suites](/quest/m0/inner-loop/server-and-e2e-clickhouse-test-speed.md) - splits `views.sql` and server dashboard tests
