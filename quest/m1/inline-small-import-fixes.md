# [S] Route settled XS/S single-issue fixes directly to Fix PRs and batch trivial quest edits

## Goal

After auditing cross-host issue-import and planning transcripts, tighten `packages/cli/assets/skills/import.md` (and `packages/cli/assets/skills/plan.md` if needed, staying within `packages/cli/test/skills.test.ts`'s `INLINE_LIMIT / 2` budget) so settled single-issue `[XS]`/`[S]` fixes route directly to `Fix` PRs (`quest models <XS|S>`) and trivial 1–5 line quest folds/moves batch with other plan edits or the implementing PR rather than opening standalone `quest-import/*` PRs.

Non-goals: adding new `quest import` or `quest plan` CLI policy commands/flags, mechanically rejecting small `quest/`-only PRs in `quest pr land`, or changing external-contributor confinement (`quest triage`).

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3008](https://github.com/kixel-ai/quest/issues/3008) from the `moq-dev/moq` 24h merged-PR audit, e.g. `#15053`/`#15054`, `#15035`, `#15023`/`#15024`): ✅ tighten `import.md` (and `plan.md` if needed) after a cross-host transcript audit so settled `[XS]`/`[S]` single-issue fixes go straight to `Fix` PRs and trivial 1–5 line quest folds/moves batch instead of opening standalone `quest-import/*` PRs (rejected: building new `quest import`/`quest plan` CLI commands with reason-code policy flags/telemetry, which do not exist and add speculative machinery contrary to `VISION.md`; mechanically blocking tiny `quest/`-only PRs in `quest-land`, which is fragile against legitimate 2-line `## Waiting` unblocks; folding this into blocked `quest/m1/auto-import-t3-intake.md`).

- **Current behavior verified in code**:
  - `packages/cli/assets/skills/import.md:7-16` limits direct fixes to `one per Fix (quest models XS)` and describes `Fix` as `a tiny, low-risk change under a settled contract`, causing `/quest-import` to open standalone `quest-import/*` PRs for settled `[S]` single-issue fixes and 1–5 line quest folds/moves that pay full review + merge-queue overhead before immediate deletion.
  - `packages/cli/assets/skills/plan.md:9-11` similarly specifies inlining only `[XS]` standalone fixes.
- **Implementation steps**:
  1. **Cross-host transcript audit first** (`AGENTS.md` requirement before adding or tightening behavioral prose rules): inspect recent `/quest-import` and `/quest-plan` transcripts across hosts to verify why settled `[XS]`/`[S]` fixes and trivial quest edits took the standalone `Plan` path, and record the findings in the PR body.
  2. **Tighten `packages/cli/assets/skills/import.md` (and `packages/cli/assets/skills/plan.md` if needed)**:
     - Route settled single-issue `[XS]`/`[S]` fixes with clear implementation, tests, and ownership straight to a `Fix` PR (`quest models <XS|S>`) closing the issue instead of creating a quest file first.
     - Keep a quest file when it records a nontrivial decision, rollout/release/security gate, multi-PR coordination, or handoff state.
     - Batch trivial 1–5 line quest folds/moves into the current run's `Plan` batch or into an already-open/dispatched implementing PR's own quest cleanup instead of opening a separate standalone PR per tiny edit. Still allow a standalone PR when unblocking a `## Waiting` gate, making an urgent milestone change, or landing a fold that adds an issue's `## Closes` owner when no other batch or implementing PR is open (so the issue is not left `untriaged` in `quest issues --json` across runs).
  3. **Respect the composed inline skill budget**: `packages/cli/test/skills.test.ts:69-73` enforces `total <= INLINE_LIMIT / 2` (`15,000` chars) on every composed skill; `import` (`import + plan + grill + merge + guide`) currently measures `14,850 / 15,000` chars (`150` chars headroom). Edit tightly and trim redundant prose in `import.md`/`plan.md` so `skills.test.ts` stays green.
  4. **Keep `quest/m1/auto-import-t3-intake.md` aligned** if still open (updating its `[XS]` wording to `[XS]`/`[S]` so the future intake skill edit does not revert this change).
  5. **Maintainer approval note**: editing `packages/cli/assets/skills/` matches `INSTRUCTIONS` in `packages/core/src/paths.ts:127-146`, which triggers `agent_rules` and requires an explicit maintainer `--pick` to land the implementation PR.
- **Verification**:
  - Run `bun test packages/cli/test/skills.test.ts`, `bun run --silent quest check`, and `just gate`.

## Closes

- [kixel-ai/quest#3008](https://github.com/kixel-ai/quest/issues/3008) - route settled XS/S single-issue fixes directly to Fix PRs and batch trivial quest edits

## Related

- [Direct agent-to-agent follow-up intake](/quest/m1/auto-import-t3-intake.md) - also updates import.md and plan.md once host intake deploys
