# [S] Simplify run and yolo skills onto quest next --apply

## Goal

Update `packages/cli/assets/skills/run.md`, `packages/cli/assets/skills/yolo.md`, synced skill stubs, and `docs/agents.md` to drive coordinator rounds through `quest next --apply --json` once it has shipped and passed live dogfooding, and fix [#2896](https://github.com/kixel-ai/quest/pull/2896)'s `yolo.md:9` host-failover wording (`"only on exit 3"` stalling on SSH/probe errors and `"Restart from the top"` ambiguity vs `fleet.ranked`).

Non-goals: auto-merging skill/rule changes (this PR touches `packages/cli/assets/skills/` and requires explicit maintainer review and pick per [VISION.md](/VISION.md) and `AGENTS.md`).

## Plan

Implementation details:

1. **Transcript audit (required by `AGENTS.md` before changing skills):**
   - After [quest-next-apply.md](/quest/m1/cli-redesign/quest-next-apply.md) ships and runs on real `/quest-run` and `/quest-yolo` sessions, audit recent coordinator transcripts across hosts to verify `--apply` eliminates prose-drift failures cleanly without introducing new confusion.
2. **Minimal skill update (`packages/cli/assets/skills/{run,yolo}.md`, `.agents/skills/quest-{run,yolo}/SKILL.md`, `.claude/skills/quest-{run,yolo}/SKILL.md`, `docs/agents.md`):**
   - Apply the minimal diff from [the coordinator step spike](/docs/spikes/zero-llm-coordinator-step.md#draft-minimal-skill-diff-for-a-separate-approved-pr-after-cli-ships): switch the round step to `quest next --apply --json`, dispatch pre-admitted `dispatches[]` verbatim with their `routeCommand` and save threads via `quest loop --save`, and handle `remaining[]` (`judge`, `caused_by`/`landing_stopped` Merge picks) and `errors[]` loudly.
   - Replace `yolo.md:9`'s `"trying the next only on exit 3 (busy)"` / `"Restart from the top"` wording for any remaining ad-hoc dispatch path so unreachable or errored hosts (SSH exit `255`, admit exit `1`) fail over cleanly (applying the 1-task-per-error-host rule only when no healthy host remains) and `quest next --hosts` batches follow `fleet.ranked` while ad-hoc dispatches start from `--hosts` placement order.
   - Keep `skills.test.ts` stub sync and inline hook size budgets passing; land via explicit maintainer pick (`agent_rules`).

Tests: run `just check` and `just test` (including `packages/cli/test/skills.test.ts` and `scripts/docs.test.ts`).

## Required

- [Implement quest next --apply and dispatch_review routeCommand](/quest/m1/cli-redesign/quest-next-apply.md) - CLI command must ship and dogfood before updating coordinator skills

## Related

- [Zero-LLM mechanical coordinator step spike](/docs/spikes/zero-llm-coordinator-step.md) - draft skill diff and replay evidence
