# [M] Honor review askFirst and close remaining mechanical judge gates in quest next

## Goal

Eliminate redundant LLM coordinator judgment on mechanical PR gates in `quest next` by wiring `quest review`'s attested `askFirst` directly into `evaluatePr(..., "triage")` and resolving `landing_stopped`, `manual_dequeue`, `flagged_decisions`, `queue_only_checks`, and hold ownership deterministically so a workflow or slimmed coordinator can act directly on `merge_candidate` and recovery actions (leaving only semantic gates — `untracked_feature`, `wait_cleared`, `plan_choices`, `implemented_elsewhere`, and `trivial_edits` until [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md) lands — to agents).

Non-goals: replacing the coordinator loop itself (spiked in [spike-t3-workflow-orchestrator.md](/quest/m1/orchestrator/spike-t3-workflow-orchestrator.md)), duplicating `trivial.ts` from [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md), or weakening any `Ask first` or contributor security gate.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ make the mechanical `JUDGE` gates deterministic in `quest next` and honor `quest review`'s structured `askFirst` attestation directly in `triage()`, leaving only semantic gates (`untracked_feature`, `wait_cleared`, `plan_choices`, `implemented_elsewhere`, and `trivial_edits` until `#2454` lands) to agents (rejected: keeping `Ask first` re-judged separately from `quest review`; deferring `JUDGE` cleanup until after the orchestrator spike).

Implementation:

- **Wire `record.askFirst` into `evaluatePr(..., "triage")` (`packages/core/src/pr-policy.ts`)**:
  - `quest review` already attests `askFirst: AskFirst[]` on its commit status and review record, and `cli_auto_enqueue` (`pr-policy.ts:466-470`) already enforces it, yet `triage()` (`pr-policy.ts:693-696`) unconditionally emits all four `ASK_FIRST` gates (`plan_override`, `pivot`, `trust_boundary`, `irreversible`) into `judge` on every `merge_candidate`.
  - Mirror `cli_auto_enqueue`'s attestation check in `triage()`: when `reviewCounts(facts)` holds for the head and `record.askFirst` is `[]`, omit all four `ASK_FIRST` gates from `judge`; when `reviewCounts(facts)` holds and `record.askFirst` is non-empty, return `ask_human` with `blocker("ask_first", ...)` naming the tripped gates directly; keep the four `judge` gates whenever `!reviewCounts(facts)` (including `stale` reviews with `trivial_edits` or `parks`) or `record.askFirst === null` (older CLI review).
- **Resolve `landing_stopped` and `manual_dequeue` without raw `idleSince` (`packages/core/src/pr-policy.ts`, `packages/github/src/status.ts`, `packages/cli/src/pr/next/gather.ts`)**:
  - Today `triage()` falls back to `judge: ["landing_stopped" | "manual_dequeue"]` whenever `idleSince > stopped.at`, because any comment bumps `idleSince` even without a push or check rerun.
  - Keep `manual_dequeue` strictly under maintainer control: a push or check rerun never clears a manual dequeue; return `ask_human` (`manual_dequeue`) until an explicit subsequent maintainer pick clears it (matching `cli_auto_enqueue` at `pr-policy.ts:502-504` and Merge picks).
  - For non-manual `landing_stopped`, carry the queue-stopped head SHA and compare `facts.head !== stopped.head` plus post-drop check timestamps so an unchanged head without a fresh passing rerun stays deterministically in `dispatch_iterate` / `dispatch_review` / `ask_human`, while a new commit or fresh green check clears the stop without an LLM `judge` check.
- **Settle `flagged_decisions` and tighten `queue_only_checks` (`packages/core/src/pr-policy.ts`, `packages/cli/src/pr/next/checks.ts`)**:
  - Preserve the existing `dispatch_review` branch when `flagged && !listsReview(body)` on a writer PR (`pr-policy.ts:657-660`) so an empty `## Review` gets populated by a review pass first. When `listsReview(body)` is true and `!settlesReview(body)`, route directly to `ask_human` (`decisions_pending`) instead of emitting `merge_candidate` with `judge: ["flagged_decisions"]`, ensuring `settlesReview()` cleanly matches `Maintainer:` entries naming each `## Review` item's `path:line` (and dropping `flagged_decisions` from `judge` once matched).
  - Extend `reporter()` in `packages/cli/src/pr/next/checks.ts` to recognize `quest-land` queue contexts and reusable workflow callers so valid queue-only checks return `"queue"` instead of falling through to `judge: ["queue_only_checks"]`.
- **Expose structured hold metadata (`packages/cli/src/pr/next/action.ts`, `packages/cli/src/pr/next/classify.ts`, `packages/cli/src/pr/next/plan.ts`)**:
  - Include structured active hold details (`label`, `owner`/session if recorded, `takenAt`, `starterHold`) on `held` `wait` actions (and accept an optional `--own-session <id>` or let external orchestrators compare against their tracked runs) so a deterministic workflow can distinguish its own live runs from foreign or stale holds without `judge: ["stale_hold"]`.
- **Verification**:
  - Add unit tests in `packages/core/test/` (`pr-policy`) and `packages/cli/test/next.test.ts` covering: `reviewCounts` with `askFirst: []` clearing all four `ASK_FIRST` judge items; non-empty `askFirst` routing to `ask_human`; stale review (`trivial_edits`) and `askFirst: null` preserving fallback; `manual_dequeue` staying `ask_human` across subsequent pushes; `landing_stopped` across comment-only vs new-commit/rerun timelines; `flagged_decisions` empty `## Review` (`dispatch_review`) vs unsettled (`ask_human`) vs settled; `queue_only_checks` reusable workflows; and structured hold output.
  - Run `just check` and `just test`.

## Related

- [Spike T3 Code durable workflow as deterministic orchestrator](/quest/m1/orchestrator/spike-t3-workflow-orchestrator.md) - primary consumer of zero-LLM `quest next` actions
- [Cut shipped agent prose by about two thirds and encode its rules in the CLI](/quest/m1/cut-shipped-agent-prose.md) - adds mechanical `trivial_edits` detection
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - touches `packages/cli/src/pr/next/`
- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - aligns session-bound hold ownership
- [Use GitHub clock and full timelines in PR status cache](/quest/m0/reliability/github-cache-clock-and-timeline-truth.md) - improves timeline reads used by `landing_stopped`
