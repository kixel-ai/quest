# [S] Fix writer sessions misclassified as reviewing in telemetry records

## Goal

Stop implementation and iteration sessions that run `/quest-review` before marking a PR ready from being uploaded as `role = "reviewing"` (441 top-level sessions totaling `$2,951`/week and 729 hours/week misattributed across Claude, Codex, and Antigravity), restoring accurate `writing_cost` vs `review_cost`, `#models/health` cells, and per-role runaway baselines.

Non-goals: ClickHouse schema changes, historical session backfill, or changing `kixel-ai/token-max` output format.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after fleet telemetry and transcript forensics found `readClaude` never calls `addQuestCommand` and `roleOf` lets a trailing `quest-review` skill call overwrite `quest skill start` / `quest start` or a writer brief): ✅ fix transcript command extraction, record the briefed role in `quest records route`, and refine `roleOf` precedence directly in `packages/cli/src/telemetry/`.

Root causes verified in source:

- `packages/cli/src/telemetry/transcript.ts`: `readClaude()` never invokes `addQuestCommand()` on `Bash` tool calls (unlike `readCodex()`), so `quest skill start`, `quest skill iterate`, and `quest start` run via `Bash` are invisible to Claude transcript facts; `readAgy()` similarly checks only `quest skill` and ignores `quest start` / `quest ready` in `run_command`.
- `packages/cli/src/telemetry/records.ts`: `roleOf()` checks `facts.skills` (which for a Claude worker that ran `quest skill start` via Bash and later invoked Claude's `Skill` tool for `/quest-review` holds only `["quest-review"]`) ahead of `quest start`, and `Routing` (`packages/core/src/record.ts:136-155`) stores no briefed role, so delegated writer sessions that skip `quest skill start` and later run `/quest-review` get classified as `role = "reviewing"`. Meanwhile, `/quest-review` itself runs `quest iterate <pr>` in step 1 to take a hold (`packages/cli/assets/skills/review.md:8`), so a bare `iterate` command must never override an earlier `quest-review` skill.

Implementation:

- In `packages/cli/src/telemetry/transcript.ts`, inspect `Bash` `tool_use` commands inside `readClaude()` and `run_command` calls inside `readAgy()` with `simpleCommands` + `unwrap(..., { quest: (args) => addQuestCommand(facts, args) })`, preserving the chronological order of skills (both native `Skill` tool loads and `quest skill <name>` commands) and commands across the transcript.
- Add an optional `--role <implementing|iterating|reviewing|planning|advising>` flag to `quest records route` (`packages/cli/src/telemetry/route-command.ts`, `packages/core/src/record.ts` `Routing` type) so delegated briefs explicitly record whether the worker was dispatched to implement, iterate, or review, without treating an unroled `Routing` as writer evidence.
- In `packages/cli/src/telemetry/records.ts`, refine `roleOf()` so:
  - Reviewer pins (`pinOf(s)?.role`), `s.review`, and `input.reviewers.has(s.id)` stay authoritative for actual reviewer seats.
  - An explicit `routing.role` recorded by `quest records route` (when present) wins over later skill transitions.
  - Otherwise, the earliest role-bearing skill (across both native skill loads and `quest skill <name>` commands) or `quest start` command wins — never letting a bare `quest iterate` hold command override a `quest-review` skill (preserving the `records.ts:83-84` guarantee for delegated `/quest-review` workers) and never letting a trailing `quest-review` skill overwrite an earlier `quest-start`, `quest-iterate`, or `quest start` or a `quest/*` branch created before PR open.
- Add regression tests in `packages/cli/test/records.test.ts` and `packages/cli/test/sessions.test.ts` covering: (a) Claude, Codex, and Antigravity delegated writer sessions (`quest records route --role implementing`, `quest skill start` / `quest start` followed by `Skill: quest-review`); (b) delegated `/quest-review` sessions carrying `quest records route` (both with `--role reviewing` and legacy without `--role`) and running `quest iterate <pr>` for their hold staying `role = "reviewing"`; and (c) actual `quest review` seat sessions staying `reviewing`.

## Related

- [Rerun the unmatched review spend audit after cross-check relabeling](/quest/m1/spend-tail-and-unmatched-reviews.md) - downstream audit previously inflated by these misclassified writer sessions
