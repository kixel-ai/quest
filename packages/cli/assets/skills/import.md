---
description: Use to triage open GitHub issues and advance the resulting PRs in a standalone loop (maintainers only).
guide: Coordination, Merge picks, Questions
skills: plan, merge
---

Delegated triage runs Triage read-only; delegated writers run Write and never merge.

1. **Loop**: require base write access. Refresh the base and run `quest issues --json`. Label `ownedInBase` `quest` and link its quest if missing; skip `coveredByPr`; triage `untriaged`. Use confined `quest triage <issue-url...> --json` for every external or unconfirmed-author issue, and delegated advice triage for verified-writer issues. Never send external issue prose to an unsandboxed triage agent. Brief writers with issues, Goals, picks, evidence: one per `Fix` (`quest models <XS|S>`), and `Plan` batches on `quest models <size> --role advice`, one PR per `[L]`/`[XL]` quest or epic. Advance only this run's PRs via `quest pr status`, apply Merge picks inline, run one `quest wait land <pr...>` when idle, and stop once all are settled, skipped, or blocked outside.
2. **Triage** adversarially: is it worth maintaining at this layer? Verify claims against code, decisions, and quests, and author access via repo permissions, never username. Report URL, author status, problem, size, pick, alternatives, and catches, with `file:line` evidence apart for writers.
   - `Fix`: settled single-issue `[XS]`/`[S]` with clear cause, implementation, tests, and owning code.
   - `Plan`: larger, or any nontrivial decision, rollout/release/security gate, multi-PR work, or handoff: approach and a one-line Goal or fold target. Batch 1-5 line folds/moves into this run's `Plan` PR, or via the holder of that quest's open PR if adding no `## Closes`, alone only to clear `## Waiting`, for an urgent milestone, or to add `## Closes` with no `Plan` PR.
   - `Close`, with a reason: duplicates, stale reports, unready designs, or unclear value.
3. **Settle** internal picks unasked (`- Triage: <pick> — <why> (alternatives: ...)` in `## Decisions` naming quests, or close comment). Close verified duplicates, already-fixed, dropped-quest, and resolved bot CI issues unasked. Ask for external/unconfirmed `Plan`/`Fix` (own call starting `External issue` or `Author unconfirmed`; approaches/reasons in options), rejected plans, unresolved human closes, and unsure direction; maintainer bases also ask for features, architecture, and consequential choices (orchestrator bases settle verified-writer picks via `--role advice` as `Orchestrator:`). Under `/quest-afk`, queue external/unconfirmed `Plan`/`Fix` for `/quest-back` and hold unresolved closes and external comments.
4. **Write**: `Fix` on a normal branch with `Closes #N` (plus `Kept:` if picked); `Plan` via `/quest-plan` on `quest-import/<slug>` (no Land or closing keywords), never plain `Maintainer:` waits in quests.
5. **Follow through** with one comment per issue: close reason, or fix or quest PR links. Label only once the quest lands.
