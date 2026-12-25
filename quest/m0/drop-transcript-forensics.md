# [L] Drop transcript forensics and decision attribution and route session roles explicitly

## Goal

Cut ~6,200 LoC of brittle client-side transcript scraping, T3 SQLite reading, Jaccard `Agent:` bullet-diffing, and telemetry command-name normalization (`decisions.ts`, `posted.ts`, `transcript-parse.ts`, `transcript.ts`, `core/decisions.ts`, and `core/command.ts`'s `commandName`/`argvName` normalizer) while fixing the `$2,951`/week writer-as-reviewing misattribution bug by attributing session roles directly from `quest records route --role`, `quest review` pins, and branch prefixes (`quest/*`, `quest-plan/*`).

Non-goals: removing session cost/spend collection (`quest records flush`, `sessions.ts`, `records.ts`, `send.ts`), reversing [kixel-ai/quest#2358](https://github.com/kixel-ai/quest/issues/2358) (`token-max` migration), or breaking `server-skew` on historical ClickHouse `decisions` or older senders' `command` strings.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet, superseding the deleted `quest/m0/telemetry-role-attribution.md` quest): ✅ delete `decisions.ts`, `posted.ts`, `transcript-parse.ts`, `transcript.ts`, `core/decisions.ts`, and `core/command.ts`'s `commandName`/`argvName` normalizer from the shipped CLI, move the weekly audit's `messages()` reader into `scripts/audit-messages.ts`, keep `isCommandName` (for `server-skew`) and `simpleCommands` (for `PreToolUse` hooks/rules), determine session `role` from `quest records route --role` + review pins + child-PR `coordinating` lineage + branch prefixes, and drop `quest setup --decisions` / `--no-decisions` (rejected: dropping typed-message scraping from `mistake-audit.md`; keeping a ~100L transcript skill-line scanner for `roleOf`; full eviction of all telemetry out of `quest` CLI).

Decided 2026-12-25 (maintainer, `/quest-plan` backlog pruning, superseding the 2026-12-19 spend audit decision): ✅ retire `quest/m1/spend-tail-and-unmatched-reviews.md` without its seven-day rerun, since its fixes shipped in [#2264](https://github.com/kixel-ai/quest/pull/2264) and [#2352](https://github.com/kixel-ai/quest/pull/2352) and writer sessions misclassified as `reviewing` would contaminate the result until this quest lands (rejected: deferring the rerun behind this quest; keeping it as-is).

Implementation:

- **Delete transcript-forensics & decision-attribution modules from shipped CLI**:
  - Move the typed user-message reader (`messages()`, `claudeLogs`, and its minimal T3/Claude/Codex user-turn helpers) out of `packages/cli/src/telemetry/transcript-parse.ts` into a standalone `scripts/audit-messages.ts` script so the shipped `quest` binary drops all 914 lines of `transcript-parse.ts` while weekly [mistake-audit.md](/quest/m1/mistake-audit.md) keeps local typed-message coverage.
  - Delete `packages/cli/src/telemetry/decisions.ts`, `packages/cli/src/telemetry/posted.ts`, `packages/cli/src/telemetry/transcript-parse.ts`, `packages/cli/src/telemetry/transcript.ts`, and CLI decision extraction, `projectedAnswers`, `sessionAnswers`, `sessionPosts`, `bodyHistory`, and `/ingest/decisions` posting in `packages/cli/src/telemetry/send.ts` (keep server-side `parseDecisions` in `packages/core/src/decisions.ts` only if `packages/server` / `server-skew` still validates `/ingest/decisions` from older senders).
  - Keep a minimal ~20-line `transcriptStart` helper in `send.ts` (or `sessions.ts`) so hooks still read the first timestamp line of a transcript without pulling in `transcript-parse.ts`.
  - In `packages/core/src/command.ts`, delete `commandName`, `argvName`, `scriptNames`, `argvNames`, and the `SUBCOMMANDS` telemetry command-name normalizer (~200L), keeping `isCommandName` and `COMMAND_LIMIT` for server wire validation (`packages/core/src/record.ts` and `host-metrics.ts`) and keeping `simpleCommands` (actively used by `packages/cli/src/quest/rules.ts` and `packages/cli/src/quest/hooks.ts` for `PreToolUse` guards and `sessionCalls`). Note: if [collapse-gate.md](/quest/m0/collapse-gate.md) has not landed yet, leave a trivial 5-line `basename(argv[0])` fallback in `gate.ts` so the two quests remain completely parallel.
- **Explicit role attribution via `quest records route --role` and lineage**:
  - Store explicit session roles in a dedicated local per-session state file (`saveRole`/`readRole` under `logDirectory("role", env)` in `packages/cli/src/review/routing.ts`), keeping `Routing` and `parseRouting` in `packages/core/src/record.ts` unchanged (`server-skew` stays untouched).
  - Add optional `--role <implementing|iterating|reviewing|planning|coordinating>` to `quest records route` (`packages/cli/src/telemetry/route-command.ts`, `packages/cli/src/commands/telemetry.ts`, and `codexRoute` in `packages/cli/src/quest/hooks.ts`) supporting two valid call forms:
    - **Full routing + role** (delegated sessions): `--size --harness --model --effort [--arm --cohort --passed] [--role <role>]` validates and calls `saveRouting(...)`, and when `--role` is given also calls `saveRole(...)`.
    - **Role-only** (user-started sessions with no model-routing decision): `quest records route --role <role>` without `--size`/`--harness`/`--model`/`--effort`/`--arm`/`--cohort`/`--passed` skips `saveRouting(...)` and calls only `saveRole(...)`, identifying the session via the existing hooks/env (`codexRoute` in `hooks.ts` for Codex, `--claude-session` injected by `claudeRoute` for Claude Code, or `ANTIGRAVITY_CONVERSATION_ID` for Antigravity; giving a subset of the routing flags still fails validation).
  - Update `packages/cli/assets/skills/run.md` and `packages/cli/assets/skills/yolo.md` (explicitly authorized by this quest) so user-started `/quest-run` and `/quest-yolo` coordinator sessions run `quest records route --role coordinating` at startup.
  - Simplify `roleOf()` in `packages/cli/src/telemetry/records.ts` (removing `SKILL_ROLES`, `transcriptFacts`, `emptyPolls`, and `person` waits) while preserving shipped precedence (`packages/cli/src/telemetry/records.ts:150-175` and `packages/cli/test/records.test.ts:1177-1199`):
    1. Reviewer pins (`pinOf(s)?.role`) and `s.review` / `input.reviewers.has(s.id)` stay authoritative for `quest review` seat sessions (`"reviewing"`).
    2. Explicit session role (`readRole`, recorded by `quest records route --role`) wins next (so delegated writers running `/quest-review` stay `"implementing"` or `"iterating"`, and user-started `/quest-run`/`/quest-yolo` sessions are `"coordinating"` even before spawning children).
    3. Parent inheritance: a subagent with no pin or explicit role inherits its parent's role unless that parent is `"coordinating"` (matching shipped `records.ts:161-164`).
    4. Branch prefix, PR ownership, and child-PR lineage (matching shipped `records.ts:165-174`):
       - `quest-plan/`|`quest-recurring/`|`quest-import/` branch → `"planning"`.
       - When the session owns no PR (`!own`) and is not on a `quest/` branch (`!branch?.startsWith("quest/")`), if its descendants reached PRs (`pullsOf(s).via === "children"`, never for ordinary subagent spawns) → `"coordinating"`.
       - If it owns a PR (`own`) → `s.start < own.created ? "implementing" : "iterating"`.
       - If on a `quest/` branch → `"implementing"`.
    5. Fallback → `"interactive"`.
- **Drop `quest setup --decisions` / `--no-decisions` cleanly**:
  - Remove `--decisions` / `--no-decisions` flags and consent prompts from `packages/cli/src/commands/install.ts` and `packages/cli/src/telemetry/telemetry-config.ts`, while tolerating an existing `telemetry.decisions` key in `~/.config/quest/config.json` so hosts upgraded before [kixel-ai/dotfiles#1447](https://github.com/kixel-ai/dotfiles/issues/1447) do not error on parse.
- **Docs & tests**:
  - Delete `decisions.test.ts`, `posted.test.ts`, `transcript-parse.test.ts`, and `command.test.ts` parser cases; update `records.test.ts`, `sessions.test.ts`, `send.test.ts`, `route-command.test.ts`, and `docs/telemetry.md` / `docs/agents.md` to cover `--role` attribution and verify writer sessions running `/quest-review` stay `"implementing"` / `"iterating"`.
  - Verification: `just check`, `just test`, and `server-skew` pass.

## Related

- [Add fleet host probing, reviewer readiness, and routeCommand to quest next](/quest/m0/coordinator-fleet-scheduling.md) - emits `--role` in `routeCommand`
- [Collapse quest gate and supervise into a slot semaphore and scope wrapper](/quest/m0/collapse-gate.md) - removes `argvName` from `gate.ts`
- [kixel-ai/dotfiles#1447](https://github.com/kixel-ai/dotfiles/issues/1447) - guards and removes `--decisions` in `py/dotfiles/sync/quest_hooks.py`
