# [M] Harden destructive-migration landing gates, agent_rules coverage, and VISION/AGENTS doc checks

## Goal

Close three mechanical safety and doc-drift gaps across landing policy and CI checks: (1) enforce `destructive_migration` (`DROP TABLE`/`COLUMN`, `TRUNCATE`, or unread migration diffs) across `triage`, `auto_land`, and `queue_tick` (`packages/core/src/pr-policy.ts`, `packages/cli/src/pr/next/{gather,classify}.ts`, `packages/cli/src/pr/landing-gates.ts`, `packages/cli/src/pr/hold.ts`, `packages/land/src/land-gates.ts`) as well as `cli_auto_enqueue`, (2) protect every gate-defining file (`packages/core/src/paths.ts`, `packages/core/src/pr-policy.ts`, `packages/cli/src/quest/context.ts`, `packages/cli/src/quest/rules.ts`, `packages/cli/src/quest/hooks/`, and `docs/context.md`) under `INSTRUCTIONS` (`agent_rules` in `packages/core/src/paths.ts`), and (3) include `VISION.md` in `scripts/docs.test.ts` and both `VISION.md` and `AGENTS.md` in `packages/cli/test/docs-drift.test.ts` so broken links or retired CLI commands fail CI mechanically.

Non-goals: duplicating `quest_drop` (already landed in [#2948](https://github.com/kixel-ai/quest/pull/2948)), re-implementing `quest-import/*` `Maintainer:` wait checks (already enforced in `packages/cli/src/pr/landed.ts:36-69`), closing raw `gh api` hook bypasses (tracked in [#2939](https://github.com/kixel-ai/quest/pull/2939)), or switching `quest.toml` to `decisions = "orchestrator"` (tracked in [Enable orchestrator decisions on kixel-ai/quest](/quest/m1/enable-orchestrator-decisions.md)).

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit):

- ✅ Enforce `destructive_migration` across `triage`, `auto_land`, `queue_tick`, and `cli_auto_enqueue` on every base (holding even on `decisions = "orchestrator"` bases per [2026-12-29-orchestrator-advice-and-quest-drop.md](/docs/decisions/2026-12-29-orchestrator-advice-and-quest-drop.md)), expand `INSTRUCTIONS` (`agent_rules`) to cover `paths.ts`, `hooks/`, and the four gate-defining files required before switching `kixel-ai/quest` to orchestrator decisions, and add `VISION.md`/`AGENTS.md` to docs link and command-drift tests (rejected: leaving `destructive_migration` enforced only in `quest pr ready` and relying on prose waits as in `quest/m1/drop-quest-snapshots.md:12`).

### 1. Shared `destructive_migration` gate across `triage`, `auto_land`, `queue_tick`, and `cli_auto_enqueue`

- Extract a pure `destructiveMigrationReason(files: readonly ChangedFile[] | null)` helper in `packages/core/src/pr-policy.ts` (reusing `MIGRATION` and `DESTRUCTIVE` and returning a clear reason on `DROP TABLE`/`COLUMN`, `TRUNCATE`, or a migration file whose diff `added` lines are `null`; fail closed when `files === null` and a changed path matches `MIGRATION`).
- Add `destructiveMigration?: string | null` to `LandFacts` (inherited by `TriageFacts`), add `destructive_migration` to `LAND_GATES` (bypassed only by `manualPick && head === picked`, matching `agent_rules` and `quest_drop`), include `"destructive_migration"` in `LAND_ORDER.auto_land` and `LAND_ORDER.queue_tick`, and add it to `triage()`'s `picks` beside `agent_rules` and `quest_drop` so `quest next` emits `ask_human` (`destructive_migration`) and preserves `pr-policy.test.ts`'s `candidate => auto_land` nesting invariant. Reuse `destructiveMigrationReason()` inside `enqueueBlockers()` so all four modes agree on every base.
- Wire `destructiveMigration`:
  - In `packages/cli/src/pr/next/gather.ts` and `packages/cli/src/pr/next/classify.ts`: only when a PR's changed paths (`sweep.files` + `renamedFrom`) contain a path matching `MIGRATION`, fetch `headFiles(reader, repository, base, status.head)` to extract added `+` lines from `patch` (failing closed if `headFiles` returns `null` past GitHub's 300-file limit) and pass `destructiveMigration` into `evaluatePr(..., "triage")`. Zero extra API calls run for PRs touching no migrations.
  - In `packages/cli/src/pr/landing-gates.ts` (`readGates()` / `GatedHead`), `packages/cli/src/pr/hold.ts` (`refusal()`), and `packages/land/src/land-gates.ts` / `land-queue.ts`: compute `destructiveMigration` from `head.files` (and fail closed via `headTreePaths` if `head.files === null` and any changed path matches `MIGRATION`).

### 2. Protect gate-defining files under `agent_rules`

- Ensure `INSTRUCTIONS` in `packages/core/src/paths.ts:116-135` lists all six self-protecting gate definitions:
  - `packages/core/src/paths.ts` (defines `INSTRUCTIONS` and `instructionReason()` itself)
  - `packages/core/src/pr-policy.ts`
  - `packages/cli/src/quest/context.ts`
  - `packages/cli/src/quest/rules.ts`
  - `packages/cli/src/quest/hooks/`
  - `docs/context.md`
  (If [#2939](https://github.com/kixel-ai/quest/pull/2939)'s `fix-pr-body-and-hook-guards` already added `rules.ts` and `docs/context.md`, add the remaining entries without duplication.)
- Verify `instructionReason()` matches both sides of a rename for every entry so an orchestrator cannot remove a file from `INSTRUCTIONS` or loosen its own policy, context, or hook rules unasked.

### 3. Cover `VISION.md` and `AGENTS.md` in docs CI checks

- Add `VISION.md` to `PAGE` in `scripts/docs.test.ts:18` so every link and anchor in `VISION.md` is verified on every gate run.
- Add `VISION.md` and `AGENTS.md` to `FILES` in `packages/cli/test/docs-drift.test.ts:11` so retired or misspelled `quest <subcommand>` names in either file fail CI mechanically.

### Verification

- Unit tests in `packages/core/test/pr-policy.test.ts` (including cross-mode nesting assertions across `triage`, `manual_land`, `auto_land`, `queue_tick`, and `cli_auto_enqueue` on both maintainer and orchestrator bases), `packages/core/test/paths.test.ts`, `packages/cli/test/next-gather.test.ts`, `packages/cli/test/hold-protected.test.ts`, `packages/land/test/land-queue-picks.test.ts`, `scripts/docs.test.ts`, and `packages/cli/test/docs-drift.test.ts`.
- Run `just gate`.

## Related

- [Enable orchestrator decisions on kixel-ai/quest](/quest/m1/enable-orchestrator-decisions.md) - consumes the expanded `agent_rules` protection
- [Drop quest_snapshots once its compact replacements have proved out](/quest/m1/drop-quest-snapshots.md) - destructive migration PR that motivated enforcing `destructive_migration` across `triage`, `auto_land`, and `queue_tick`
