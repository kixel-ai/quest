# Brainstorm audit

Goal: step back across the codebase, `quest/` tree, recent history, and telemetry to surface what to delete, simplify, unify, or replace, challenge settled decisions or undercut quests that clash with reality, and propose concrete bold bets or throwaway spikes.

Look for:
- **Deletions and simplifications**: entire layers, compatibility shims, duplicate subsystems, or legacy paths that cost more in complexity and review churn than they earn.
- **Undercut quests and stale decisions**: open quests or settled maintainer decisions that clash with how the codebase actually evolved, or where a meaningfully simpler long-term direction now exists.
- **Repeated pain**: subsystems generating multi-round review churn, frequent `quest advise` calls, closed-unmerged PRs, or recurring `## Caused by` escapes (use `quest query` where available).
- **Bold bets and spikes**: state-of-the-art techniques or structural rewrites (assume development time is not an obstacle; optimize for speed and correctness, in that order) that can be tested with a quick, measurable throwaway spike before committing to a full rewrite.

Filter out tracked or in-flight work (`quest pr list`, open quests). Keep the PR focused on proposals rather than unsolicited large rewrites: delete clearly obsolete quests with evidence, revise stale plans where safe, and add concrete `## Waiting` follow-up quests (each with a `Maintainer:` choice list, rationale, and measurable spike or outcome) for architectural simplifications, decision reversals, and bold bets.
