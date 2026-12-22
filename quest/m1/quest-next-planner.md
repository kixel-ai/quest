# [L] Add deterministic quest next --json coordinator planner and slim skill prose

## Goal

Replace error-prone coordinator state-machine prose across `assets/AGENTS.md` and `assets/skills/{run,afk,import}.md` (~30 KB) with a tested deterministic CLI planner (`quest next --json`) that classifies every open PR and ready quest, checks the auto-merge gates a program can decide, names the ones it cannot, and emits ranked actions, then slim the skill prose to drive it.

Non-goals: spawning subagents directly from the `quest` binary (harnesses still own delegation via `delegate_task`) or duplicating `quest status` raw inspection output.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ add `quest next --json` (deterministic PR/quest action planner + auto-merge gate evaluator) and slim `run.md`/`AGENTS.md` prose around it (rejected: keeping coordinator state-machine logic solely in skill prose).

Implementation:
1. **Deterministic planner (`packages/cli/src/next.ts`, wired in `main.ts`):**
   - Combine `quest pr list`, `quest unblocked --unclaimed`, `quest waiting --check`, and live `quest status` checks into one read-only planner `quest next [--afk] [--json]`.
   - Classify each open PR and ready quest into an explicit typed action with exact reasons, ranked by priority (`finish` before `start`, ascending `idleSince` for actionable PRs):
     - `merge_candidate` (every mechanical gate passed: counting review, checks passed excluding candidate-only checks, writer or `security-pass exempt` bot, no open `## Waiting`, findings, or `AFK (unsure)`, and settled `quest-plan/*` and `quest-import/*` PRs on the same terms) with a `judge` list naming each gate the CLI cannot decide: overriding a settled plan or goal, a major architecture or API pivot, a trust-boundary widening, an untracked feature PR, and whether post-review edits are trivial. The coordinator settles that list before queueing, so an unrecorded direction change never merges on the command's word (rejected: an `auto_merge` action claiming every gate was verified);
     - `dispatch_iterate` (conflicts, failed checks, open findings, `next revise`, missing counting review, cleared draft waits, abandoned holds);
     - `dispatch_review` (ready/unreviewed contributor security pass or writer PR ready for review);
     - `dispatch_start` (unclaimed ready quest with ranked `models`, `role`, `arm`, `cohort`);
     - `ask_human` (exact `Ask first` gate, `next decide` lock, unsettled `quest-plan/*` or `quest-import/*` choices, external takeover, or maintainer wait with structured context);
     - `wait` (in merge queue, awaiting required checks, fresh hold by another session, or outside wait).
   - Output concise plain text for humans and stable JSON (`--json`) for coordinators and autonomous dispatchers.
2. **Slim skill prose (`assets/AGENTS.md`, `assets/skills/{run,afk,yolo,merge}.md`):**
   - Replace duplicated PR-triage, hold-skip, and auto-merge gate checklists with `quest next --json` (or `quest next --afk --json`), keeping harness delegation, prompting, exceptions, and the `judge` checks in skill prose.
3. **Verification:** Add thorough unit tests in `test/next.test.ts` covering every state transition, mechanical gate, `judge` entry, contributor clearance rule, hold expiry, and `--afk` behavior; verify skill/rule tests pass with `just check` and `just test`.

## Required

- [Cut coordinator prompts and measure what is left by kind](/quest/m1/human-out-of-loop-rules.md) - settles the boundaries `quest next` encodes

## Related

- [Organize packages/cli into domain modules, split review.ts and main.ts, and move assets/](/quest/m1/restructure/cli-modules-and-assets.md) - co-locates CLI modules cleanly
