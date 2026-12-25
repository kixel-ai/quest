# [M] Cap coordinator and planner effort, rotate proactively, and size dispatch_iterate in quest next

## Goal

Cut runaway coordinator, iterate, and planner token burn by emitting deterministic iterate sizes and `routeCommand` on `dispatch_iterate` in `quest next`, triggering proactive pre-compaction coordinator rotation in `quest loop` / `quest next`, capping coordinator and planner effort at `medium`, and warning when a host runs a stale `quest` binary.

Non-goals: managing host upgrade timers or `~/.codex/config.toml` directly (tracked in [kixel-ai/dotfiles#1535](https://github.com/kixel-ai/dotfiles/issues/1535)), or replacing `quest writer` / adding single-PR `quest next [pr...]` (owned by [next-single-pr-json-and-exit-codes.md](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after ClickHouse telemetry showed coordinators averaged `$22–$43/session` and up to `$175` / `113M` cache reads running `opus-5-6 xhigh` and `neon high` while waiting for compaction; `L` iterates averaged `$34.47/session` because `quest next` omits size/models/`routeCommand` on `dispatch_iterate`; `agy/neon xhigh` planners burned `$1,126` in 3 days; and 5 stale host CLIs burned `$10K+` in 3 days on retired features): ✅ include `dispatch_iterate` sizing + `routeCommand`, proactive pre-compaction coordinator rotation, `medium` effort caps in coordinator/planner skills, and a stale-CLI notice (rejected: `dispatch_iterate` sizing only without skill edits; skipping).

Implementation:

- **Deterministic `dispatch_iterate` sizing & `routeCommand` (`packages/cli/src/pr/next.ts`)**:
  - Extend the `dispatch_iterate` action schema in `nextAction` (`packages/cli/src/pr/next.ts:154-169`) with `size: Size`, `arm: Arm | null`, `cohort: string | null`, and `models: RoutedModel[]` (each carrying a filled-in `routeCommand` with `--role iterating`, mirroring `dispatch_start`).
  - Size mechanical iterates to `XS` (`conflict`, `caused_by`, `abandoned_hold` with passing review, or single formatting/metadata fix) and small targeted fixes to `S` (single failed check or 1–2 non-high findings), escalating to `M` (or the PR's base quest size, capped at `L`) only for multi-finding or high-severity rework. In `gather()` (`packages/cli/src/pr/next.ts:740-845`), batch `prState({ pulls })` (degrading cleanly on `PrStateUnavailableError` or missing ingest token) so PRs enrolled in an active writer A/B cohort (`writers.arm`/`cohort`) retain that arm first in `models`.
- **Proactive pre-compaction coordinator rotation (`packages/cli/src/pr/loop.ts`, `packages/cli/src/pr/next.ts`)**:
  - Add `startedAt: string` and `rounds: number` (defaulting cleanly on first save for a session) to `Checkpoint` in `packages/cli/src/pr/loop.ts` (pre-production: update `loop.json` shape directly with no shims).
  - In `quest next` rotation detection (`packages/cli/src/pr/next.ts`), emit a `rotate` action with reason `loop_budget` once the owning coordinator session reaches `60 minutes` elapsed OR `25` saved loop rounds (in addition to existing `compacted` and `runaway` triggers) so coordinators hand off cleanly before accumulating multi-hour `100M+` cache-read bloat.
- **Coordinator & planner effort guidance + stale-CLI check (`packages/cli/assets/skills/run.md`, `packages/cli/assets/skills/yolo.md`, `packages/cli/assets/skills/plan.md`, `packages/cli/src/quest/hooks.ts`, `packages/cli/src/pr/next.ts`)**:
  - Update `packages/cli/assets/skills/run.md` and `packages/cli/assets/skills/yolo.md` to use `dispatch_iterate`'s `models[0].routeCommand` verbatim instead of manually guessing iterate size, and specify `medium` effort for coordinator sessions (never `xhigh` or `high` for routine loop dispatch).
  - Update `packages/cli/assets/skills/plan.md` to run planning sessions at `medium` effort by default (escalating only for explicit user-asked deep architecture spikes).
  - Emit a non-blocking one-line notice once per session/run when the running `quest` binary is older than the repository's pinned/latest release version (or checkout `package.json` version in `kixel-ai/quest`), pointing to `quest upgrade` / host update.
- **Tests & docs**: update `docs/routing.md`, `packages/cli/test/next.test.ts`, `packages/cli/test/loop.test.ts`, and `packages/cli/test/hooks.test.ts` covering `dispatch_iterate` sizing across conflict/single-check/multi-finding cases, writer A/B arm retention, proactive 60m/25-round `rotate` triggers, and stale-CLI notices.

## Related

- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - also attaches status/routing fields on single-PR `quest next`
- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - also touches `hooks.ts` and `next.ts`
