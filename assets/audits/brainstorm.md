# Brainstorm audit

Recurring headless audit (distinct from interactive `/quest-brainstorm`: do not load `/quest-brainstorm` or stay read-only; produce the audit PR and next-run stub per `Running an audit` below).

Goal: step back across the codebase, `quest/` tree, recent history, and telemetry to surface what to delete, simplify, unify, or replace, challenge settled decisions or undercut quests that clash with reality, and propose concrete bold bets or throwaway spikes.

Look for:
- **Deletions and simplifications**: entire layers, compatibility shims, duplicate subsystems, or legacy paths that cost more in complexity and review churn than they earn.
- **Undercut quests and stale decisions**: open quests or settled maintainer decisions that clash with how the codebase actually evolved, or where a meaningfully simpler long-term direction now exists.
- **Repeated pain**: subsystems generating multi-round review churn, frequent mid-PR branch `quest advise` calls (excluding routine pre-start `--quest` critiques), closed-unmerged PRs, or recurring `## Caused by` escapes (use `quest query` where available).
- **Bold bets and spikes**: state-of-the-art techniques or structural rewrites (assume development time is not an obstacle; optimize for speed and correctness, in that order) that can be tested with a quick, measurable throwaway spike before committing to a full rewrite.

Filter out tracked or in-flight work (`quest pr list`, open quests). Never delete open quests or rewrite settled plans on your own: put every proposed quest deletion, plan rewrite, decision reversal, or bold spike as a `Maintainer:` choice list under PR `## Waiting` (or as a `## Waiting` follow-up quest with rationale and measurable spike/outcome), leaving deletions to their own picked PR per Deletion.
