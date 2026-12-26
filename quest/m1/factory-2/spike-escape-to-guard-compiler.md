# [S] Spike escape-to-guard lint compiler and 30-day backtest

## Goal

Build and validate an on-demand escape-to-guard compiler script over recent `v_escaped_bugs` and fixed `review_findings` in `kixel-ai/quest` and `moq-dev/moq` that turns recurring bug classes into mechanically backtested lint/AST rules (`ast-grep`, Clippy, Biome, or `quest check`), publishing a precision/recall scorecard in `docs/spikes/escape-to-guard.md` and filing passing guards as GitHub issues in each owning repository:

1. **Cluster recurring defects:** query the last 30 days of `v_escaped_bugs` (plus fixed high/medium `review_findings` and false-refutation escapes where `outcome = 'refuted'` preceded an escape) in `kixel-ai/quest` and `moq-dev/moq`, grouping by `(repository, path_glob, diff_pattern)` to surface top recurring bug classes.
2. **Synthesize mechanical guards:** for each recurring cluster (`>=3` occurrences), draft a concrete mechanical check (`ast-grep` rule, Clippy `disallowed_methods`/lint, Biome rule, or structural test/validator) plus a minimal regression test extracted from the historical culprit/fix diff pair — strictly producing real candidate guards rather than throwaway evals ([2026-11-23-stop-evals.md](/docs/decisions/2026-11-23-stop-evals.md)).
3. **Deterministic matched 30-day historical backtest:** run each synthesized guard offline (zero LLM tokens) across the **same 30-day commit window on `main`** as the escape clusters (avoiding a shorter fixed commit count like 500 commits, which spans only ~4 days on high-velocity `moq-dev/moq`) in a disposable local worktree to measure **historical escape recall** (fires on culprits, clean on fixes), **30-day precision**, and **false positives per 1,000 commits**.
4. **Deliver through the `/quest-import` funnel:** file GitHub issues in each owning repository (`kixel-ai/quest` or `moq-dev/moq`) for every guard achieving `>=90%` precision over the matched 30-day window (attaching the exact rule draft, regression test, and precision/recall + FP/1k-commits scorecard), honoring [mistake-audit.md](/quest/m1/mistake-audit.md)'s Dec 13 `/quest-import` decision and cross-repo issue boundaries.

**Kill criteria:** abort automated guard compilation if `<25%` of recurring escape clusters yield mechanical guards achieving `>=90%` precision across the matched 30-day backtest window (post-triage `/quest-import` issue acceptance is tracked afterward as a follow-up health metric rather than gating this spike PR).

Non-goals: opening automated draft PRs directly in repositories, running live `REVIEW.md`/`CONTEXT.md` prose-ablation cohorts before [spike-sequential-experiments.md](/quest/m1/factory-2/spike-sequential-experiments.md) clears its kill criteria, or editing shipped agent rules/skills directly.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 spikes):

- ✅ Deliver passing synthesized guards via an on-demand CLI/script run over `kixel-ai/quest` and `moq-dev/moq` that outputs a matched-window precision/recall scorecard and files GitHub issues in each owning repo through the existing `/quest-import` funnel (rejected: read-only report with no filing tool; background daemon directly opening draft PRs).
- ✅ Keep live `REVIEW.md` prose-ablation experiments deferred until [spike-sequential-experiments.md](/quest/m1/factory-2/spike-sequential-experiments.md) validates orthogonal sequential layers, keeping `AGENTS.md`'s 1-experiment-per-surface cap intact during this spike (rejected: amending `AGENTS.md` immediately to run prose ablation concurrently).

Implementation guidance:

1. **Cluster extraction (`quest query` + local git):**
   - Pull the last 30 days of `v_escaped_bugs` joined with culprit/fix diffs and `review_findings` (`fixed` + `refuted`-then-escaped pairs) for `kixel-ai/quest` and `moq-dev/moq`.
   - Group deterministically by file extension, path prefix, and changed AST/API symbols before asking an advice-ladder model (`gemini-4-neon` or `claude-opus-5-6`, never Astra per [2026-12-26-ban-astra-advice.md](/docs/decisions/2026-12-26-ban-astra-advice.md)) to cluster and draft candidate mechanical guards for recurring classes.
   - Deduplicate against existing open issues, quests, and lints in each owning repo before drafting or filing.
2. **Deterministic 30-day backtester:**
   - Run candidate `ast-grep` / Biome / Clippy checks in a disposable worktree (under `.tmp/`, gated via `quest gate` for Rust/heavy builds) across culprit commits, fix commits, and the full matched 30-day commit range on `main` (sampling uniformly only if a heavy Cargo lint exceeds budget, and reporting exact sample coverage + FP per 1,000 commits).
   - Score each candidate rule on: culprits caught, fixes clean, matched-window precision, false positives per 1,000 commits, and execution time per run.
3. **Deliverable:**
   - Commit the reusable on-demand script (with unit tests for clustering/backtest scoring), `docs/spikes/escape-to-guard.md` with the precision/recall scorecard across clusters, and links to every filed GitHub issue in `kixel-ai/quest` and `moq-dev/moq`.

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Mistake audit](/quest/m1/mistake-audit.md) - weekly manual audit whose recurring bug discovery and 2-week prose-sunset rule this compiler automates
- [Spike orthogonal mSPRT sequential experiment backtest](/quest/m1/factory-2/spike-sequential-experiments.md) - gates follow-up live prose-ablation cohorts
