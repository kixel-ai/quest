# [S] Move non-Windows repo-root contract tests out of packages/cli/test

## Goal

Stop pure `docs/`, `quest/`, and `nix/node-modules-hook.sh` edits in `kixel-ai/quest` from invalidating `@kixel-ai/quest-cli` and re-running all 170 CLI test files (3,713 tests, 47s average across 955 `test-packages` runs in 7d) by relocating repo-root contract tests out of `packages/cli/test/` into `scripts/` while keeping Windows-exercised tests (`justfile.test.ts`) running on Windows CI.

Non-goals: splitting `packages/cli`'s cross-importing subsystems into separate `quest.toml` domains, decoupling `packages/land`'s 17 CLI imports or `tests/e2e`'s workspace dependency closure, or introducing a JS import analyzer (being deleted in [cut-test-build-system-emulators.md](/quest/m0/ci/cut-test-build-system-emulators.md)).

## Plan

Decided 2027-01-01 (orchestrator, `/quest-plan` after 7-day CPU telemetry audit and PR `#3110` validation showing markdown-only `docs/` + `quest/` edits re-running all 3,713 CLI tests):

- **Relocate non-Windows repo-root contract tests from `packages/cli/test/` into `scripts/`:**
  - Move `packages/cli/test/docs-drift.test.ts` (which reads `README.md`, `SETUP.md`, `AGENTS.md`, `VISION.md`, `llms.txt`, and `docs/**/*.md`) and the `docs/context.md` / `docs/vision.md` sync checks from `packages/cli/test/skills.test.ts` and `packages/cli/test/rules.test.ts` into `scripts/` under the fast `[tests.docs]` or `[tests.test-scripts-cli]` task (~1–2s).
  - Move `packages/cli/test/node-modules-hook.test.ts` (which reads `nix/node-modules-hook.sh`) into `scripts/` under a `nix/node-modules-hook.sh`-scoped task (or `[tests.test-scripts]`, adding `nix/node-modules-hook.sh` to its `paths`).
  - Keep `packages/cli/test/justfile.test.ts` inside `@kixel-ai/quest-cli` (declaring `justfile` in `[tests.test-packages.unit_inputs]."@kixel-ai/quest-cli"`), because `windows-test` runs `bun run test` (which ignores `scripts/`) and `justfile.test.ts` exercises Windows CRLF handling against real `jq`.
- **Update `quest.toml`:**
  - Ensure `[tests.docs]` / `[tests.test-scripts]` / `[tests.test-scripts-cli]` include every moved test and its repo-root `paths`, and verify `@kixel-ai/quest-cli` no longer reads `docs/` or `nix/node-modules-hook.sh`.
- **Verification:** `just gate` passes, and `quest test --tier gate --json` / a simulated `docs/` + `quest/` edit runs `quest-check` and `docs` without selecting `test-packages:@kixel-ai/quest-cli`.

## Related

- [Cut build-system emulators from quest test back to coarse fail-closed hashing](/quest/m0/ci/cut-test-build-system-emulators.md) - coarse opt-in JS workspace hashing relies on explicit `unit_inputs`, making removing repo-root reads from `packages/cli/test/` directly reduce CLI test invalidations
