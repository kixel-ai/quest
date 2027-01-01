# [S] Add cold-start external /quest-run compatibility-floor e2e test

## Goal

Mechanically verify [VISION.md](/VISION.md)'s *"External `/quest-run` is a compatibility floor"* invariant with a hermetic end-to-end test proving that a cold-start outside repository—with zero `kixel.quest` credentials, no `quest-land`, no Nix/flake requirement, and optional host-level `models.json` overrides—can run `quest init`, `quest check`, `quest next --apply --json`, `quest start`, `quest review`, `quest pr ready`, and `quest gate` cleanly from start to finish, fixing any internal-fleet assumptions discovered along the way.

Non-goals: adding plugin extensibility, standing up live GitHub or LLM network calls in tests, or testing internal `packages/server` / `packages/land` / `packages/cache` deployments.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ add a cold-start external-user e2e contract test in `m1` so Quest's public compatibility floor is verified mechanically on every gate run rather than assumed by prose.

- **Hermetic cold-start external-user suite (`packages/cli/test/external-compat.test.ts`):**
  - Spin up a fresh temporary Git repository (no `flake.nix`, no `quest.toml` or minimal non-Nix `quest.toml`, no `.git/quest/` state) with a clean environment stripping all internal-fleet variables (`QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, `QUEST_TASK_CACHE_URL`, `QUEST_TASK_CACHE_TOKEN`, `QUEST_LAND_*`).
  - Point `quest` at a local fake GitHub server (reusing existing test-support harness) and stubbed reviewer binaries, exercising both built-in default routing and a host-level `$XDG_CONFIG_HOME/quest/models.json` override.
  - Drive the full external `/quest-run` lifecycle end-to-end:
    1. `quest init` + `quest check` (zero errors, clean stub/reference setup).
    2. `quest next --json` and `quest next --apply --json` (cleanly surfaces ready quests and PR actions with zero internal-fleet/telemetry errors or warnings on stderr).
    3. `quest start` on a sample `[S]` quest (creates branch + draft PR cleanly).
    4. `quest review` (runs stubbed local reviewer, records review, passes without attempting `kixel.quest` ingest or failing on absent telemetry tokens).
    5. `quest pr ready` (marks PR ready cleanly on a standard GitHub repo without `quest-land`).
    6. `quest gate -- <cmd>` (admits and runs a local command cleanly without Nix or remote cache).
  - Fix any internal-fleet leak, missing-token error, or hardcoded `kixel.quest` / `quest-land` assumption surfaced by the test.
- **Verification:**
  - Confirm the new test runs in `test-packages` (`@kixel-ai/quest-cli`) with zero network calls and deterministic timing.
  - Run `just gate`.
