# [S] Unify session identity across harnesses and simplify routing

## Goal

Centralize calling-session detection across Claude Code, Codex, and Antigravity into one `packages/cli/src/sys/session.ts` module—fixing the silent no-op where `quest gate` and `quest wait` drop all Antigravity wait telemetry—and streamline `quest records route` to auto-infer `--harness` and accept compact `--entry` / `--json` input.

Non-goals: changing Codex's trusted `PreToolUse` routing interception boundary or changing telemetry role precedence (handled in [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ unify `claude`/`codex`/`agy` session detection into one `packages/cli/src/sys/session.ts` helper used by every command and hook, fixing Antigravity wait logging, and simplify `quest records route` to infer `--harness` from the active session and accept `--entry <harness/model/effort>` or `--json` (rejected: leaving 4 duplicate `ANTIGRAVITY_CONVERSATION_ID` snippets scattered across `cli` with `logWait()` silently ignoring Antigravity).

Implementation:

- **Single session identity module & end-to-end Antigravity wait/host telemetry (`packages/cli/src/sys/session.ts`, `packages/cli/src/telemetry/records.ts`, `packages/core/src/host-metrics.ts`)**:
  - Export `envSessions(env)` and `callingSession(env, ancestors?)` covering `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, and `ANTIGRAVITY_CONVERSATION_ID` in one place.
  - Replace the duplicate Antigravity session fallbacks in `packages/cli/src/pr/waits.ts:35-40`, `packages/cli/src/commands/pr.ts:141-145`, `packages/cli/src/pr/hold-owners.ts:101-102`, `packages/cli/src/review/routing.ts:242-243`, and `packages/cli/src/telemetry/implementer.ts`.
  - Wire Antigravity sessions all the way through record upload and host metrics: update `buildRecords()` (`packages/cli/src/telemetry/records.ts:190-207`, which currently sets `local = s.harness === "agy" ? null : facts` and discards waits as `null`) so Antigravity sessions emit their logged `waits`, and add `"agy"` to `HOST_HARNESSES` (`packages/core/src/host-metrics.ts:150`, verifying server/ClickHouse acceptance) so host gate runs attribute Antigravity callers too.
- **Streamline `quest records route` (`packages/cli/src/telemetry/route-command.ts`, `packages/cli/src/commands/telemetry.ts`, `packages/cli/src/quest/hooks.ts`)**:
  - Infer `--harness` automatically from the calling session/hook when omitted (still rejecting an explicit `--harness` that contradicts the running harness).
  - Accept `--entry <harness/model/effort>` or `--json <routing-json>` (matching `quest models --json` / `quest next --json` entries directly) alongside the existing flags, updating `codexRoute()` (`packages/cli/src/quest/hooks.ts:624-656`) to parse the same shared `routeCommand()` definition outside Codex's sandbox.
- **Tests**: add unit tests in `packages/cli/test/` and `packages/core/test/` verifying Antigravity waits flow from `logWait()` into `buildRecords()`'s uploaded `SessionRecord.waits`, Antigravity callers validate in `HOST_HARNESSES`, session resolution works consistently across all three harnesses (including nested harness env inheritance), and `quest records route` infers `--harness` and parses `--entry`/`--json` (including `codexRoute()`).

## Related

- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - uses `sys/session.ts` to resolve session-bound hold tokens
- [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - uses `sys/session.ts` for `SessionStart` hold renewal
- [Drop transcript forensics and decision attribution and route session roles explicitly](/quest/m0/drop-transcript-forensics.md) - adds `--role` to `routeCommand`
