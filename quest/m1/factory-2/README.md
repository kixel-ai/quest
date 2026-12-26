# Software Factory 2.0 spikes

## Goal

Validate the highest-leverage closed-loop learning and ceremony-collapsing bets for scaling `quest` 10x–100x through evidence-gated spikes with explicit kill criteria before amending settled routing, review, experiment, or merge-queue policy:

- **Closed-loop outcome learning:** offline quota shadow-price routing & signed `/policy/bundle` schema ([spike-policy-bundle-and-quota-router.md](/quest/m1/factory-2/spike-policy-bundle-and-quota-router.md)), orthogonal always-valid mSPRT sequential experiment backtesting ([spike-sequential-experiments.md](/quest/m1/factory-2/spike-sequential-experiments.md)), and recurring escape-to-guard lint synthesis with matched 30-day backtesting ([spike-escape-to-guard-compiler.md](/quest/m1/factory-2/spike-escape-to-guard-compiler.md)).
- **Collapsing review and queue ceremony:** live writer-PR post-finding proof-carrying witness verification ([spike-witness-review-build.md](/quest/m1/factory-2/spike-witness-review-build.md) and [spike-witness-review-readout.md](/quest/m1/factory-2/spike-witness-review-readout.md)), 30-day offline disjoint-cone parallel landing & sandboxed AST commutative merge replay ([spike-disjoint-cone-and-ast-merge.md](/quest/m1/factory-2/spike-disjoint-cone-and-ast-merge.md)), and out-of-sample 30-day offline optimistic fast-track Lane-1 classification ([spike-optimistic-lane-classifier.md](/quest/m1/factory-2/spike-optimistic-lane-classifier.md)).

Non-goals: duplicating in-flight `m0/ci` fleet-CI execution or `m1/orchestrator` deterministic-gate / T3-workflow quests, running throwaway LLM evals ([2026-11-23-stop-evals.md](/docs/decisions/2026-11-23-stop-evals.md)), running a competing multi-writer experiment alongside active `*-astra-opus`, breaking standalone OSS `quest` usage without `kixel.quest`, or rewriting GitHub PRs and `quest/` Markdown into an external work-graph store (deferred until throughput demands it).

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 clean-room redraw):

- ✅ Scope this epic to evidence-gated spikes for closed-loop learning and ceremony collapse in `m1`, leaving in-flight `m0/ci` and `m1/orchestrator` work untouched, dropping the speculative `K=2` multi-writer experiment so `AGENTS.md`'s 1-writer-experiment cap stays uncompromised beside active `*-astra-opus`, and deferring a GitHub-as-projection / decoupled Work Graph rewrite until scale demands it (rejected: expanding the plan now to rewrite `quest/` and GitHub PR state; running a K=2 multi-writer pilot beside `*-astra-opus`; narrowing to learning-only or queue-only tracks).
- ✅ Preserve all settled policies during these spikes (`2026-12-01` read-only `kixel.quest`, `2026-11-22` static binary ladders, `2026-11-23` no throwaway evals, `AGENTS.md` 1-experiment-per-surface cap, and bors pre-merge green on `main`); each spike produces a measured report under `docs/spikes/` with explicit kill criteria and gates any policy amendment on a follow-up maintainer pick.

## Related

- [Fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - target execution substrate for live disjoint-cone landing and future sandboxed critics
- [Deterministic orchestration, WIP caps, and efficiency visibility](/quest/m1/orchestrator/README.md) - parallel m1 track eliminating coordinator LLM plumbing
- [Unified A/B experiment framework](/quest/m1/experiments/README.md) - active experiment registry evaluated by the mSPRT backtest
- [Mistake audit](/quest/m1/mistake-audit.md) - weekly escape and refutation audit automated by the escape-to-guard compiler
- [Model check](/quest/m1/model-check.md) - milestone model-ladder and multiplier refresh automated by dynamic policy bundles
