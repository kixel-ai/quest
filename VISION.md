Turn software development into an autonomous, closed-loop factory where a tiny team out-ships a big-tech org at 10/10 startup speed and near-zero escape rates. Humans set vision, guard trust boundaries, make irreversible or direction-changing calls, and steer off anomalies; agents plan, prove, build, review, land, and recover the rest.

## What Quest replaces

- **Issue trackers and hidden memory**: Git-native Markdown DAG (`quest/`) and repo decisions (`docs/decisions/`, `VISION.md`). One quest is one PR; merging deletes it beside the code. Moving toward host-configured intake for internal follow-ups; GitHub issues stay the default elsewhere and the untrusted inbox for external contributors and alerts.
- **PR babysitting and approval fatigue**: local multi-model review (`quest review`), deterministic gates (`quest next`), and earned autonomy calibrated on escapes. Shrink blast radius until every product repo can run `[repo] decisions = "orchestrator"` safely—reserving humans for vision, trust boundaries, agent rules, and irreversible calls.
- **LLM babysitting loops and alert relay**: move zero-judgment coordination into deterministic CLI mechanics (`quest next`, moving toward `quest next --apply`) so agents spend turns planning, proving, and writing code, while CI, nightly, and prod alerts route straight to agents.
- **Synthetic evals and slow PR CI**: live benchmark in ClickHouse (`kixel.quest`) judged on 7-day `## Caused by` escapes, wall-clock cycle time, and catch quality. Land fast on `main` via `quest-land` with zero PR CI; isolate release blast radius with `stable` gates, canary soaks, and automated rollback.

## Product boundary

- **External `/quest-run` is a compatibility floor**: outside users run `/quest-run`, `quest next`, `quest review`, and `quest gate` with clean defaults and host-level `models.json` overrides, without dragging Quest into general-purpose plugin extensibility.
- **Quest serves product repos, not itself**: T3 Code runs agents, GitHub stays the forge, and `kixel.quest` is read-only visibility (trends, anomalies, backlogs). Keep `packages/server`, `packages/land`, `packages/cache`, and `quest test`/`mkFlake` lean in this monorepo: build or rewrite only what compounds product-repo velocity, proof strength, or reliability, and delete the rest.

## Bets to favor

- **Prove as much as possible**: crush `## Caused by` escapes with formal proofs, exhaustive state-machine model checks, property tests, fuzzers, simulations, and differential oracles. Spend tokens and compute aggressively whenever more verification or parallel exploration cuts escapes or wall-clock time—never pinch tokens at the cost of quality or speed.
- **Make mistakes cheap to reverse**: pair fast `main` landings with `stable`/canary promotion gates, fail-closed contracts, and automated bisect/revert so agents can be unleashed without fear.
- **Mechanical gates over prose**: turn recurring mistakes into CLI checks, hooks, types, or lint rules; delete prose rules that fail to cut escapes across two weekly audits.
- **Ruthless pruning and bold rewrites**: coding time is abundant; architectural drag is not. Delete weak layers, shrink CLI/server surface continuously, and prove 10× bets with throwaway spikes instead of bolting onto legacy code.

## Anti-goals

- **No replacing T3 Code, agent clouds, or GitHub**: `kixel.quest` stays visibility only—no custom agent runner, scheduler, or inbox.
- **No custom CI platform or build-system clone**: stay on `just`, `mise`, Nix, and GitHub Actions (no pull workers, log viewers, task-runner clones, or `qemu-user`/binfmt).
- **No synthetic evals, review courtrooms, or spend-cap throttles**: no throwaway evals, cross-seat judging, tiebreakers, advisors, or spend caps that stall shipping.
- **No silent drift**: never auto-merge agent-rule/skill/`VISION.md` edits, leave unsettled `Maintainer:` waits in `/quest-import`, upload transcripts, or put model routing in `quest.toml`.
